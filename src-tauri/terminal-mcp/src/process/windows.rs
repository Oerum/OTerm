use super::{Identity, Process};
use std::{
    ffi::{c_void, OsString},
    mem::{size_of, transmute},
    os::windows::ffi::OsStringExt,
    ptr::from_mut,
    sync::OnceLock,
};
use windows::{
    core::{s, w, PWSTR},
    Wdk::System::Threading::{ProcessBasicInformation, PROCESSINFOCLASS},
    Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, HMODULE, NTSTATUS, WAIT_TIMEOUT},
        System::{
            LibraryLoader::{GetModuleHandleExW, GetProcAddress, GET_MODULE_HANDLE_EX_FLAG_PIN},
            Threading::{
                GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject,
                PROCESS_BASIC_INFORMATION, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
                PROCESS_SYNCHRONIZE,
            },
        },
    },
};

type QueryProcess =
    unsafe extern "system" fn(HANDLE, PROCESSINFOCLASS, *mut c_void, u32, *mut u32) -> NTSTATUS;

pub struct ProcessTable(QueryProcess);

impl ProcessTable {
    pub fn new() -> Option<Self> {
        static QUERY_PROCESS: OnceLock<Option<QueryProcess>> = OnceLock::new();
        QUERY_PROCESS
            .get_or_init(|| unsafe {
                let mut ntdll = HMODULE::default();
                GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_PIN, w!("ntdll.dll"), &mut ntdll)
                    .ok()?;
                let address = GetProcAddress(ntdll, s!("NtQueryInformationProcess"))?;
                // The pinned module remains loaded and the signature matches its SDK ABI.
                Some(transmute::<
                    unsafe extern "system" fn() -> isize,
                    QueryProcess,
                >(address))
            })
            .map(Self)
    }

    pub fn lookup(&self, pid: u32) -> Option<Process> {
        unsafe {
            let handle = OwnedHandle(
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    false,
                    pid,
                )
                .ok()?,
            );
            let mut info = PROCESS_BASIC_INFORMATION::default();
            let size = size_of::<PROCESS_BASIC_INFORMATION>() as u32;
            let mut returned = 0;
            let status = (self.0)(
                handle.0,
                ProcessBasicInformation,
                from_mut(&mut info).cast(),
                size,
                &mut returned,
            );
            if status.0 < 0 || returned != size || info.UniqueProcessId != pid as usize {
                return None;
            }
            let parent = u32::try_from(info.InheritedFromUniqueProcessId).ok()?;
            let mut started = FILETIME::default();
            let mut exited = FILETIME::default();
            let mut kernel = FILETIME::default();
            let mut user = FILETIME::default();
            GetProcessTimes(handle.0, &mut started, &mut exited, &mut kernel, &mut user).ok()?;
            let mut path = [0u16; 32_768];
            let mut len = path.len() as u32;
            QueryFullProcessImageNameW(
                handle.0,
                PROCESS_NAME_WIN32,
                PWSTR(path.as_mut_ptr()),
                &mut len,
            )
            .ok()?;
            if WaitForSingleObject(handle.0, 0) != WAIT_TIMEOUT {
                return None;
            }
            Some(Process {
                identity: Identity {
                    pid,
                    started: (u64::from(started.dwHighDateTime) << 32)
                        | u64::from(started.dwLowDateTime),
                },
                parent,
                executable: OsString::from_wide(&path[..len as usize]).into(),
            })
        }
    }
}

pub(crate) struct OwnedHandle(pub HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}
