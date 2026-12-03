use crate::process::{Identity, OwnedHandle};
use std::{io, os::windows::io::AsRawHandle, time::Duration};
use tokio::net::windows::named_pipe::{NamedPipeClient, NamedPipeServer, ServerOptions};
use windows::{
    core::{PCWSTR, PWSTR},
    Win32::{
        Foundation::{
            LocalFree, ERROR_ACCESS_DENIED, ERROR_BROKEN_PIPE, ERROR_FILE_NOT_FOUND, ERROR_NO_DATA,
            ERROR_PIPE_BUSY, ERROR_PIPE_NOT_CONNECTED, HANDLE, HLOCAL,
        },
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
                SDDL_REVISION_1,
            },
            GetTokenInformation, TokenLogonSid, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
            TOKEN_GROUPS, TOKEN_QUERY,
        },
        Storage::FileSystem::{
            CreateFileW, FILE_CREATE_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FILE_GENERIC_READ,
            FILE_GENERIC_WRITE, FILE_SHARE_MODE, OPEN_EXISTING, SECURITY_IDENTIFICATION,
            SECURITY_SQOS_PRESENT,
        },
        System::{
            Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId},
            Threading::{GetCurrentProcess, OpenProcessToken},
        },
    },
};

const ACCESS: u32 = (FILE_GENERIC_READ.0 | FILE_GENERIC_WRITE.0) & !FILE_CREATE_PIPE_INSTANCE.0;

pub struct Listener {
    identity: Identity,
    sddl: Vec<u16>,
    pipe: Option<NamedPipeServer>,
}

impl Listener {
    pub fn bind(identity: Identity) -> io::Result<Self> {
        let sid = logon_sid()?;
        // Deny the owner implicit WRITE_DAC, and grant this logon only the client rights.
        let sddl = wide(&format!("D:P(A;;RC;;;OW)(A;;0x{ACCESS:x};;;{sid})"));
        let pipe = create_pipe(identity, &sddl)?;
        Ok(Self {
            identity,
            sddl,
            pipe: Some(pipe),
        })
    }

    pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
        loop {
            // An overlapped read belongs to one connection. Never reuse its server handle.
            let pipe = match self
                .pipe
                .take()
                .map(Ok)
                .unwrap_or_else(|| create_pipe(self.identity, &self.sddl))
            {
                Ok(pipe) => pipe,
                Err(err) if is(&err, &[ERROR_ACCESS_DENIED, ERROR_PIPE_BUSY]) => {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    continue;
                }
                Err(err) => return Err(err),
            };
            match pipe.connect().await {
                Ok(()) => return Ok(pipe),
                Err(err)
                    if is(
                        &err,
                        &[ERROR_BROKEN_PIPE, ERROR_NO_DATA, ERROR_PIPE_NOT_CONNECTED],
                    ) => {}
                Err(err) => return Err(err),
            }
        }
    }
}

fn create_pipe(identity: Identity, sddl: &[u16]) -> io::Result<NamedPipeServer> {
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
        .map_err(os_error)?;
    }
    let _descriptor = LocalAllocation(HLOCAL(descriptor.0));
    let mut security = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: false.into(),
    };
    unsafe {
        ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .max_instances(1)
            .create_with_security_attributes_raw(
                name(identity),
                (&mut security as *mut SECURITY_ATTRIBUTES).cast(),
            )
    }
}

pub async fn connect(identity: Identity) -> io::Result<NamedPipeClient> {
    let name = wide(&name(identity));
    loop {
        match open_pipe(&name) {
            Err(err)
                if is(
                    &err,
                    &[
                        ERROR_FILE_NOT_FOUND,
                        ERROR_PIPE_BUSY,
                        ERROR_PIPE_NOT_CONNECTED,
                    ],
                ) =>
            {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            result => return result,
        }
    }
}

fn open_pipe(name: &[u16]) -> io::Result<NamedPipeClient> {
    unsafe {
        let handle = CreateFileW(
            PCWSTR(name.as_ptr()),
            ACCESS,
            FILE_SHARE_MODE::default(),
            None,
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
            None,
        )
        .map_err(os_error)?;
        NamedPipeClient::from_raw_handle(handle.0)
    }
}

fn is(error: &io::Error, codes: &[windows::Win32::Foundation::WIN32_ERROR]) -> bool {
    codes
        .iter()
        .any(|code| error.raw_os_error() == Some(code.0 as i32))
}

pub fn client_pid(pipe: &NamedPipeServer) -> io::Result<u32> {
    let mut pid = 0;
    unsafe { GetNamedPipeClientProcessId(HANDLE(pipe.as_raw_handle()), &mut pid) }
        .map_err(os_error)?;
    Ok(pid)
}

pub fn server_pid(pipe: &NamedPipeClient) -> io::Result<u32> {
    let mut pid = 0;
    unsafe { GetNamedPipeServerProcessId(HANDLE(pipe.as_raw_handle()), &mut pid) }
        .map_err(os_error)?;
    Ok(pid)
}

fn name(identity: Identity) -> String {
    format!(r"\\.\pipe\OTerm-MCP-{}-{}", identity.pid, identity.started)
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

fn os_error(error: windows::core::Error) -> io::Error {
    io::Error::from_raw_os_error(error.code().0 & 0xffff)
}

fn logon_sid() -> io::Result<String> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).map_err(os_error)?;
        let token = OwnedHandle(token);
        let mut len = 0;
        let _ = GetTokenInformation(token.0, TokenLogonSid, None, 0, &mut len);
        if len < std::mem::size_of::<TOKEN_GROUPS>() as u32 || len > 4096 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut buffer = vec![0usize; (len as usize).div_ceil(std::mem::size_of::<usize>())];
        GetTokenInformation(
            token.0,
            TokenLogonSid,
            Some(buffer.as_mut_ptr().cast()),
            len,
            &mut len,
        )
        .map_err(os_error)?;
        let groups = &*buffer.as_ptr().cast::<TOKEN_GROUPS>();
        if groups.GroupCount != 1 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut sid = PWSTR::null();
        ConvertSidToStringSidW(groups.Groups[0].Sid, &mut sid).map_err(os_error)?;
        let _sid = LocalAllocation(HLOCAL(sid.0.cast()));
        sid.to_string()
            .map_err(|_| io::ErrorKind::InvalidData.into())
    }
}

struct LocalAllocation(HLOCAL);

impl Drop for LocalAllocation {
    fn drop(&mut self) {
        unsafe {
            let _ = LocalFree(Some(self.0));
        }
    }
}
