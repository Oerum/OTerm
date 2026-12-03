use super::role::Agent;
use oterm_mcp_ipc::process::Process;
use same_file::Handle;
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Role {
    Provider(Agent),
    CodexNode,
    Shell,
}

#[derive(Default)]
pub(super) struct Catalog {
    images: Vec<(Role, InstalledFile)>,
    codex_script: Option<InstalledFile>,
}

struct InstalledFile {
    path: PathBuf,
    identity: Handle,
}

impl InstalledFile {
    fn open(path: PathBuf) -> Option<Self> {
        let identity = Handle::from_path(&path).ok()?;
        Some(Self { path, identity })
    }

    fn same_file(&self, path: &Path) -> bool {
        Handle::from_path(path).is_ok_and(|current| current == self.identity)
    }
}

impl Catalog {
    fn add_exact(&mut self, role: Role, path: &Path) {
        self.add_managed(role, path, &[]);
    }

    fn add_managed(&mut self, role: Role, path: &Path, vendor_roots: &[&Path]) {
        if let Some(canonical) = path.canonicalize().ok().filter(|canonical| {
            (path == canonical || vendor_roots.iter().any(|root| canonical.starts_with(root)))
                && canonical.is_file()
        }) {
            self.add_image(role, canonical);
        }
    }

    fn add_image(&mut self, role: Role, path: PathBuf) {
        if native_image(&path) {
            if let Some(image) = InstalledFile::open(path) {
                self.images.push((role, image));
            }
        }
    }

    pub(super) fn codex(&self) -> Option<&Path> {
        self.images.iter().find_map(|(role, image)| {
            (*role == Role::Provider(Agent::Codex) && image.same_file(&image.path))
                .then_some(image.path.as_path())
        })
    }

    pub(super) fn image(&self, process: &Process) -> Option<Role> {
        let canonical = process.executable.canonicalize().ok()?;
        self.images.iter().find_map(|(role, image)| {
            if image.path != canonical {
                return None;
            }
            #[cfg(target_os = "linux")]
            let current = PathBuf::from(format!("/proc/{}/exe", process.identity.pid));
            #[cfg(not(target_os = "linux"))]
            let current = &process.executable;
            image.same_file(current.as_ref()).then_some(*role)
        })
    }

    pub(super) fn codex_entry_point(&self, args: &[OsString]) -> bool {
        let Some((entry, expected)) = args.first().zip(self.codex_script.as_ref()) else {
            return false;
        };
        let entry = Path::new(entry);
        entry.is_absolute()
            && entry.canonicalize().as_ref().ok() == Some(&expected.path)
            && expected.same_file(entry)
    }
}

fn installed_file(path: &Path, roots: &[&Path]) -> Option<PathBuf> {
    let canonical = path.canonicalize().ok()?;
    (canonical.is_file() && roots.iter().any(|root| canonical.starts_with(root)))
        .then_some(canonical)
}

fn native_image(path: &Path) -> bool {
    use std::io::Read;
    let mut magic = [0; 4];
    if std::fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut magic))
        .is_err()
    {
        return false;
    }
    #[cfg(windows)]
    let valid = magic.starts_with(b"MZ");
    #[cfg(target_os = "linux")]
    let valid = magic == *b"\x7fELF";
    #[cfg(target_os = "macos")]
    let valid = matches!(
        u32::from_be_bytes(magic),
        0xfeed_face
            | 0xfeed_facf
            | 0xcefa_edfe
            | 0xcffa_edfe
            | 0xcafe_babe
            | 0xcafe_babf
            | 0xbeba_feca
            | 0xbfba_feca
    );
    valid
}

#[cfg(windows)]
pub(super) fn catalog() -> Catalog {
    use windows::Win32::UI::Shell::{
        FOLDERID_LocalAppData, FOLDERID_Profile, FOLDERID_ProgramFiles, FOLDERID_RoamingAppData,
        FOLDERID_System,
    };

    let mut catalog = Catalog::default();
    let home = known_folder(&FOLDERID_Profile);
    if let Some(local) = known_folder(&FOLDERID_LocalAppData) {
        let installed = local.join("Programs/OpenAI/Codex");
        let standalone = home
            .as_ref()
            .map(|home| home.join(".codex/packages/standalone"));
        let roots: Vec<_> = standalone.iter().map(PathBuf::as_path).collect();
        catalog.add_managed(
            Role::Provider(Agent::Codex),
            &installed.join("bin/codex.exe"),
            &roots,
        );

        let winget = local.join("Microsoft/WinGet");
        let packages = winget.join("Packages");
        if let Some(path) = installed_file(&winget.join("Links/codex.exe"), &[&packages]) {
            if path
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("codex.exe"))
                && path
                    .strip_prefix(&packages)
                    .ok()
                    .and_then(|path| path.components().next())
                    .is_some_and(|part| {
                        part.as_os_str()
                            .to_string_lossy()
                            .starts_with("OpenAI.Codex_")
                    })
            {
                catalog.add_image(Role::Provider(Agent::Codex), path);
            }
        }
        catalog.add_exact(Role::Provider(Agent::Agy), &local.join("agy/bin/agy.exe"));
        catalog.add_exact(
            Role::Provider(Agent::Claude),
            &local.join("Programs/Claude/claude.exe"),
        );
        catalog.add_exact(Role::CodexNode, &local.join("Programs/nodejs/node.exe"));
    }
    if let Some(home) = home {
        let claude = home.join(".local");
        catalog.add_managed(
            Role::Provider(Agent::Claude),
            &claude.join("bin/claude.exe"),
            &[&claude.join("share/claude/versions")],
        );
    }
    if let Some(roaming) = known_folder(&FOLDERID_RoamingAppData) {
        let npm = roaming.join("npm/node_modules");
        catalog.add_exact(
            Role::Provider(Agent::Claude),
            &npm.join("@anthropic-ai/claude-code/bin/claude.exe"),
        );
        add_codex_npm(&mut catalog, &npm, "win32", "pc-windows-msvc", "codex.exe");
    }
    if let Some(programs) = known_folder(&FOLDERID_ProgramFiles) {
        for relative in [
            "PowerShell/7/pwsh.exe",
            "Git/usr/bin/bash.exe",
            "Git/bin/bash.exe",
        ] {
            catalog.add_exact(Role::Shell, &programs.join(relative));
        }
        catalog.add_exact(Role::CodexNode, &programs.join("nodejs/node.exe"));
    }
    if let Some(system) = known_folder(&FOLDERID_System) {
        catalog.add_exact(Role::Shell, &system.join("cmd.exe"));
        catalog.add_exact(
            Role::Shell,
            &system.join("WindowsPowerShell/v1.0/powershell.exe"),
        );
    }
    catalog
}

#[cfg(windows)]
fn known_folder(id: &windows::core::GUID) -> Option<PathBuf> {
    use windows::Win32::{
        System::Com::CoTaskMemFree,
        UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DEFAULT},
    };
    let path = unsafe { SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()? };
    let result = unsafe { path.to_string() }.ok().map(PathBuf::from);
    unsafe { CoTaskMemFree(Some(path.0.cast())) };
    result?.canonicalize().ok()
}

#[cfg(unix)]
pub(super) fn catalog() -> Catalog {
    let mut catalog = Catalog::default();
    for root in ["/usr", "/usr/local", "/opt/homebrew"] {
        let root = Path::new(root);
        for (agent, name, formula) in [
            (Agent::Codex, "codex", "codex"),
            (Agent::Claude, "claude", "claude-code"),
            (Agent::Agy, "agy", "antigravity-cli"),
        ] {
            let path = root.join("bin").join(name);
            catalog.add_managed(
                Role::Provider(agent),
                &path,
                &[
                    &root.join("Cellar").join(formula),
                    &root.join("Caskroom").join(formula),
                ],
            );
        }
        catalog.add_managed(
            Role::CodexNode,
            &root.join("bin/node"),
            &[&root.join("Cellar/node")],
        );
        let npm = root.join("lib/node_modules");
        #[cfg(target_os = "macos")]
        add_codex_npm(&mut catalog, &npm, "darwin", "apple-darwin", "codex");
        #[cfg(target_os = "linux")]
        add_codex_npm(&mut catalog, &npm, "linux", "unknown-linux-musl", "codex");
    }
    for shell in ["bash", "zsh", "fish", "sh", "dash", "pwsh"] {
        for bin in ["/bin", "/usr/bin"] {
            // Common distro aliases include /bin -> /usr/bin and sh -> dash.
            catalog.add_managed(
                Role::Shell,
                &Path::new(bin).join(shell),
                &[Path::new(bin), Path::new("/usr/bin")],
            );
        }
        for root in ["/usr/local", "/opt/homebrew"] {
            let root = Path::new(root);
            catalog.add_managed(
                Role::Shell,
                &root.join("bin").join(shell),
                &[&root.join("Cellar").join(shell)],
            );
        }
    }
    if let Some(home) = unix_home() {
        let codex = home.join(".codex/packages/standalone");
        let local = home.join(".local");
        catalog.add_managed(
            Role::Provider(Agent::Codex),
            &codex.join("current/bin/codex"),
            &[&codex],
        );
        catalog.add_managed(
            Role::Provider(Agent::Codex),
            &local.join("bin/codex"),
            &[&codex],
        );
        catalog.add_managed(
            Role::Provider(Agent::Claude),
            &local.join("bin/claude"),
            &[&local.join("share/claude/versions")],
        );
        catalog.add_exact(Role::Provider(Agent::Agy), &local.join("bin/agy"));
        catalog.add_exact(Role::Provider(Agent::Agy), &home.join(".agy/bin/agy"));
    }
    catalog
}

#[cfg(unix)]
fn unix_home() -> Option<PathBuf> {
    use std::{ffi::CStr, os::unix::ffi::OsStrExt, ptr};
    let mut pwd = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut result = ptr::null_mut();
    let (status, buffer) = unsafe {
        let size = libc::sysconf(libc::_SC_GETPW_R_SIZE_MAX).clamp(1024, 65536) as usize;
        let mut buffer = vec![0u8; size];
        let status = libc::getpwuid_r(
            libc::geteuid(),
            pwd.as_mut_ptr(),
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            &mut result,
        );
        (status, buffer)
    };
    if status != 0 || result.is_null() {
        return None;
    }
    let path = unsafe { CStr::from_ptr((*result).pw_dir) };
    let home = Path::new(std::ffi::OsStr::from_bytes(path.to_bytes()))
        .canonicalize()
        .ok();
    drop(buffer);
    home
}

fn add_codex_npm(catalog: &mut Catalog, root: &Path, os: &str, target: &str, filename: &str) {
    let scope = root.join("@openai");
    let package = scope.join("codex");
    let mut found_vendor = false;
    for (arch, triple_arch) in [("x64", "x86_64"), ("arm64", "aarch64")] {
        let dependency = format!("codex-{os}-{arch}");
        let vendor = format!("vendor/{triple_arch}-{target}/codex/{filename}");
        for path in [
            scope.join(&dependency).join(&vendor),
            package
                .join("node_modules/@openai")
                .join(&dependency)
                .join(&vendor),
            package.join(&vendor),
        ] {
            let before = catalog.images.len();
            catalog.add_exact(Role::Provider(Agent::Codex), &path);
            found_vendor |= catalog.images.len() > before;
        }
    }
    if found_vendor && catalog.codex_script.is_none() {
        catalog.codex_script = installed_file(&package.join("bin/codex.js"), &[&package])
            .and_then(InstalledFile::open);
    }
}

pub(super) fn launch_spelling(path: &Path) -> Option<String> {
    let path = path.to_str()?;
    #[cfg(windows)]
    let path = {
        use std::path::{Component, Prefix};
        let prefix = Path::new(path).components().next()?;
        if !matches!(prefix, Component::Prefix(p) if matches!(p.kind(), Prefix::VerbatimDisk(_))) {
            return None;
        }
        path.strip_prefix(r"\\?\")?
    };
    Some(path.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_relative_entries_and_a_directory_outside_the_install_root() {
        let executable = std::env::current_exe().unwrap().canonicalize().unwrap();
        assert!(installed_file(&executable, &[executable.parent().unwrap()]).is_some());
        assert!(installed_file(&executable, &[Path::new("outside-install")]).is_none());
        let catalog = Catalog {
            codex_script: InstalledFile::open(executable.clone()),
            ..Catalog::default()
        };
        for arg in ["codex.js", "-e", "--require", "--import", "--inspect"] {
            assert!(
                !catalog.codex_entry_point(&[OsString::from(arg), executable.as_os_str().into()])
            );
        }
    }
}
