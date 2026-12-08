use std::collections::{HashMap, HashSet};
use std::mem::size_of;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use windows::{
    core::{Error, Owned},
    Win32::{
        Foundation::ERROR_NO_MORE_FILES,
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
    },
};

pub(in crate::terminal) fn refresh_process_descendants(
    roots: impl IntoIterator<Item = u32>,
) -> Result<System, String> {
    let snapshot = process_parents().map_err(|err| err.to_string())?;
    let pids = descendant_pids(snapshot, roots);
    let mut system = System::new().map_err(|err| err.to_string())?;
    if !pids.is_empty()
        && system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&pids),
            true,
            ProcessRefreshKind::nothing().with_cmd(UpdateKind::OnlyIfNotSet),
        ) == 0
    {
        return Err("No selected processes could be refreshed".into());
    }
    Ok(system)
}

fn process_parents() -> Result<Vec<(u32, u32)>, Error> {
    // ToolHelp owns no per-process handles; Owned closes the snapshot on every exit.
    let snapshot = unsafe { Owned::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)?) };
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    unsafe { Process32FirstW(*snapshot, &mut entry)? };
    let mut parents = Vec::new();
    loop {
        parents.push((entry.th32ProcessID, entry.th32ParentProcessID));
        match unsafe { Process32NextW(*snapshot, &mut entry) } {
            Ok(()) => {}
            Err(err) if err.code() == ERROR_NO_MORE_FILES.to_hresult() => return Ok(parents),
            Err(err) => return Err(err),
        }
    }
}

fn descendant_pids(
    parents: impl IntoIterator<Item = (u32, u32)>,
    roots: impl IntoIterator<Item = u32>,
) -> Vec<Pid> {
    let roots: HashSet<_> = roots.into_iter().collect();
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut pending = Vec::new();
    for (pid, parent) in parents {
        if roots.contains(&pid) {
            pending.push(pid);
        }
        children.entry(parent).or_default().push(pid);
    }
    let mut seen = HashSet::new();
    let mut selected = Vec::new();
    while let Some(pid) = pending.pop() {
        if seen.insert(pid) {
            selected.push(Pid::from_u32(pid));
            if let Some(children) = children.get(&pid) {
                pending.extend(children);
            }
        }
    }
    selected
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_nested_and_disjoint_roots_without_unrelated_or_orphaned_processes() {
        let parents = [(5, 3), (2, 1), (6, 99), (1, 0), (3, 2), (7, 0), (8, 7)];
        let mut selected = descendant_pids(parents, [1, 2, 7, 99, 2]);
        selected.sort_unstable_by_key(|pid| pid.as_u32());
        assert_eq!(
            selected.into_iter().map(Pid::as_u32).collect::<Vec<_>>(),
            [1, 2, 3, 5, 7, 8]
        );
    }
}
