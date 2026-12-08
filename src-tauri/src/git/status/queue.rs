use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{watch, Mutex, Semaphore};

static SCAN_PERMITS: Semaphore = Semaphore::const_new(2);

pub(super) async fn discover_root<T: Send + 'static>(
    resolve: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let permit = SCAN_PERMITS
        .acquire()
        .await
        .expect("status permits stay open");
    tokio::task::spawn_blocking(move || {
        // Discovery can outlive a cancelled IPC request. Keep its blocking work bounded.
        let _permit = permit;
        resolve()
    })
    .await
    .map_err(|err| err.to_string())?
}

type PendingScan<T> = watch::Sender<Option<Result<T, String>>>;
type Scan<T> = dyn Fn(&Path) -> T + Send + Sync;

pub(super) struct StatusQueue<T> {
    pending: Mutex<HashMap<PathBuf, Option<PendingScan<T>>>>,
    scan: Box<Scan<T>>,
}

impl<T: Clone + Send + Sync + 'static> StatusQueue<T> {
    pub(super) fn new(scan: impl Fn(&Path) -> T + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            pending: Mutex::new(HashMap::new()),
            scan: Box::new(scan),
        })
    }

    pub(super) async fn read(self: &Arc<Self>, root: PathBuf) -> Result<T, String> {
        let mut result = {
            let mut pending = self.pending.lock().await;
            let start_worker = !pending.contains_key(&root);
            let batch = pending.entry(root.clone()).or_default();
            let receiver = batch
                .get_or_insert_with(|| watch::channel(None).0)
                .subscribe();
            if start_worker {
                tokio::spawn(self.clone().drain(root));
            }
            receiver
        };
        let result = result
            .wait_for(Option::is_some)
            .await
            .map_err(|err| err.to_string())?;
        result.as_ref().expect("status batch result").clone()
    }

    async fn drain(self: Arc<Self>, root: PathBuf) {
        loop {
            let permit = SCAN_PERMITS
                .acquire()
                .await
                .expect("status permits stay open");
            // New callers can share a queued scan. Once it starts, they require a fresh scan.
            let batch = self
                .pending
                .lock()
                .await
                .get_mut(&root)
                .unwrap()
                .take()
                .unwrap();
            if batch.receiver_count() > 0 {
                let queue = self.clone();
                let scan_root = root.clone();
                let result = tokio::task::spawn_blocking(move || (queue.scan)(&scan_root))
                    .await
                    .map_err(|err| err.to_string());
                batch.send_replace(Some(result));
            }
            drop(permit);

            let mut pending = self.pending.lock().await;
            if pending[&root].is_none() {
                pending.remove(&root);
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::{poll_fn, Future};
    use std::pin::Pin;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::task::Poll;
    use std::time::Duration;

    async fn enqueue(mut read: Pin<&mut impl Future>) {
        assert!(poll_fn(|cx| Poll::Ready(read.as_mut().poll(cx).is_pending())).await);
    }

    #[tokio::test]
    async fn coalesces_queued_reads_and_runs_a_fresh_bounded_batch_after_an_active_read() {
        let revision = Arc::new(AtomicUsize::new(1));
        let (started, mut scans) = tokio::sync::mpsc::unbounded_channel();
        let scan = {
            let revision = revision.clone();
            move |root: &Path| {
                let revision = revision.load(Ordering::SeqCst);
                let (release, held) = mpsc::channel();
                started.send((root.to_path_buf(), release)).unwrap();
                held.recv_timeout(Duration::from_secs(10)).unwrap();
                revision
            }
        };
        let summary = StatusQueue::new(scan.clone());
        let detail = StatusQueue::new(scan);
        let main = PathBuf::from("main");
        let linked = PathBuf::from("linked");
        let third = PathBuf::from("third");
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut first = Box::pin(summary.read(main.clone()));
            enqueue(first.as_mut()).await;
            let (root, finish_first) = scans.recv().await.unwrap();
            assert_eq!(root, main);

            let mut unrelated = Box::pin(summary.read(linked.clone()));
            enqueue(unrelated.as_mut()).await;
            let (root, finish_linked) = scans.recv().await.unwrap();
            assert_eq!(root, linked);
            assert_eq!(SCAN_PERMITS.available_permits(), 0);

            let runtime_thread = std::thread::current().id();
            let (discovery_started, mut discovery) = tokio::sync::oneshot::channel();
            let (finish_discovery, hold_discovery) = mpsc::channel();
            let discover = tokio::spawn(discover_root(move || {
                assert_ne!(std::thread::current().id(), runtime_thread);
                discovery_started.send(()).unwrap();
                hold_discovery
                    .recv_timeout(Duration::from_secs(10))
                    .unwrap();
                Ok(())
            }));
            assert!(
                tokio::time::timeout(Duration::from_millis(50), &mut discovery)
                    .await
                    .is_err()
            );

            revision.store(2, Ordering::SeqCst);
            let mut fresh = Box::pin(summary.read(main.clone()));
            enqueue(fresh.as_mut()).await;
            let mut duplicate = Box::pin(summary.read(main.clone()));
            enqueue(duplicate.as_mut()).await;
            let mut cancelled = Box::pin(summary.read(main.clone()));
            enqueue(cancelled.as_mut()).await;
            drop(cancelled);
            assert!(scans.try_recv().is_err());

            finish_linked.send(()).unwrap();
            assert_eq!(unrelated.await, Ok(1));
            discovery.await.unwrap();
            discover.abort();
            assert!(discover.await.unwrap_err().is_cancelled());
            let mut other_flavor = Box::pin(detail.read(third.clone()));
            enqueue(other_flavor.as_mut()).await;
            assert!(
                tokio::time::timeout(Duration::from_millis(50), scans.recv())
                    .await
                    .is_err()
            );
            finish_discovery.send(()).unwrap();
            let (root, finish_third) = scans.recv().await.unwrap();
            assert_eq!(root, third);
            finish_third.send(()).unwrap();
            assert_eq!(other_flavor.await, Ok(2));

            finish_first.send(()).unwrap();
            assert_eq!(first.await, Ok(1));
            let (root, finish_fresh) = scans.recv().await.unwrap();
            assert_eq!(root, main);
            finish_fresh.send(()).unwrap();
            assert_eq!(tokio::join!(fresh, duplicate), (Ok(2), Ok(2)));
            assert!(scans.try_recv().is_err());
        })
        .await
        .unwrap();
    }
}
