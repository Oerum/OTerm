use std::fs;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const INTEGRATION_PS1: &str = include_str!("../../shell-integration/oterm.ps1");
const INTEGRATION_BASH: &str = include_str!("../../shell-integration/oterm.bash");
const INTEGRATION_ZSH: &str = include_str!("../../shell-integration/oterm.zsh");
const INTEGRATION_FISH: &str = include_str!("../../shell-integration/oterm.fish");
const INTEGRATION_CMD: &str = include_str!("../../shell-integration/oterm.cmd");
const INTEGRATION_NU: &str = include_str!("../../shell-integration/oterm.nu");
const INTEGRATION_ELV: &str = include_str!("../../shell-integration/oterm.elv");

#[derive(Debug, Clone)]
pub struct ShellLaunchPlan {
    pub extra_args: Vec<String>,
    pub env: Vec<(String, String)>,
}

pub fn prepare_shell_launch(shell_id: &str) -> Result<ShellLaunchPlan, String> {
    let root = integration_root()?;
    write_integration_assets(&root)?;

    match shell_id {
        "pwsh" | "powershell" => Ok(launch_powershell(&root, shell_id)),
        "cmd" => Ok(launch_cmd(&root)),
        "bash" => Ok(launch_posix(&root, "bash", "oterm.bash")),
        "zsh" => Ok(launch_posix(&root, "zsh", "oterm.zsh")),
        "fish" => Ok(launch_posix(&root, "fish", "oterm.fish")),
        "nu" => Ok(launch_posix(&root, "nu", "oterm.nu")),
        "elvish" => Ok(launch_posix(&root, "elvish", "oterm.elv")),
        "wsl" => Ok(launch_wsl(&root)),
        _ => Ok(ShellLaunchPlan {
            extra_args: Vec::new(),
            env: vec![("OTERM_SHELL_INTEGRATION".into(), "0".into())],
        }),
    }
}

fn integration_root() -> Result<PathBuf, String> {
    #[cfg(unix)]
    let dir = format!("oterm-{}", unsafe { libc::geteuid() });
    #[cfg(not(unix))]
    let dir = "oterm";
    let parent = std::env::temp_dir().join(dir);
    ensure_private_dir(&parent)?;
    let base = parent.join("shell-integration");
    ensure_private_dir(&base)?;
    Ok(base)
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    let res = fs::DirBuilder::new().mode(0o700).create(dir);
    #[cfg(not(unix))]
    let res = fs::create_dir(dir);
    if let Err(err) = res {
        if err.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(err.to_string());
        }
    }
    let meta = fs::symlink_metadata(dir).map_err(|err| err.to_string())?;
    #[cfg(unix)]
    let valid =
        meta.is_dir() && meta.uid() == unsafe { libc::geteuid() } && (meta.mode() & 0o777) == 0o700;
    #[cfg(not(unix))]
    let valid = meta.is_dir();
    if !valid {
        return Err(format!("Unsafe directory: {}", dir.display()));
    }
    Ok(())
}

fn write_integration_assets(root: &Path) -> Result<(), String> {
    write_file(root.join("oterm.ps1"), INTEGRATION_PS1)?;
    write_file(root.join("oterm.bash"), INTEGRATION_BASH)?;
    write_file(root.join("oterm.zsh"), INTEGRATION_ZSH)?;
    write_file(root.join("oterm.fish"), INTEGRATION_FISH)?;
    write_file(root.join("oterm.cmd"), INTEGRATION_CMD)?;
    write_file(root.join("oterm.nu"), INTEGRATION_NU)?;
    write_file(root.join("oterm.elv"), INTEGRATION_ELV)?;
    Ok(())
}

fn write_file(path: PathBuf, contents: &str) -> Result<(), String> {
    if matches!(fs::symlink_metadata(&path), Ok(m) if m.file_type().is_symlink()) {
        return Err(format!("Refusing to overwrite symlink: {}", path.display()));
    }
    #[cfg(unix)]
    {
        let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .and_then(|mut f| std::io::Write::write_all(&mut f, contents.as_bytes()))
            .and_then(|()| fs::rename(&tmp, &path))
            .map_err(|err| {
                let _ = fs::remove_file(&tmp);
                err.to_string()
            })
    }
    #[cfg(not(unix))]
    {
        fs::write(path, contents).map_err(|err| err.to_string())
    }
}

fn ps1_path(root: &Path) -> String {
    root.join("oterm.ps1").to_string_lossy().into_owned()
}

fn posix_path(root: &Path, file: &str) -> String {
    root.join(file).to_string_lossy().into_owned()
}

fn launch_powershell(root: &Path, shell_id: &str) -> ShellLaunchPlan {
    let path = ps1_path(root);
    let escaped = escape_ps_single(&path);
    let command = format!("& {{ . '{escaped}' }}");
    let mut extra_args = vec!["-NoExit".into(), "-Command".into(), command];
    if shell_id == "powershell" {
        extra_args.insert(0, "-NoLogo".into());
    }
    ShellLaunchPlan {
        extra_args,
        env: vec![("OTERM_SHELL_INTEGRATION".into(), "1".into())],
    }
}

fn launch_cmd(root: &Path) -> ShellLaunchPlan {
    let path = root.join("oterm.cmd").to_string_lossy().into_owned();
    ShellLaunchPlan {
        extra_args: vec!["/K".into(), path],
        env: vec![("OTERM_SHELL_INTEGRATION".into(), "1".into())],
    }
}

fn launch_posix(root: &Path, shell: &str, file: &str) -> ShellLaunchPlan {
    let path = posix_path(root, file);
    let escaped = escape_sh_single(&path);
    let command = match shell {
        "fish" => format!("source '{escaped}'; exec fish"),
        "nu" => format!("source '{escaped}'; exec nu"),
        "elvish" => format!("source '{escaped}'; exec elvish"),
        "zsh" => format!("source '{escaped}'; exec zsh -l"),
        _ => format!("source '{escaped}'; exec bash -l"),
    };
    ShellLaunchPlan {
        extra_args: vec!["-l".into(), "-c".into(), command],
        env: vec![("OTERM_SHELL_INTEGRATION".into(), "1".into())],
    }
}

fn launch_wsl(root: &Path) -> ShellLaunchPlan {
    let path = posix_path(root, "oterm.bash");
    let wsl_path = windows_to_wsl_path(&path);
    let escaped = escape_sh_single(&wsl_path);
    let command = format!("source '{escaped}'; exec bash -l");
    ShellLaunchPlan {
        extra_args: vec![
            "-e".into(),
            "bash".into(),
            "-l".into(),
            "-c".into(),
            command,
        ],
        env: vec![("OTERM_SHELL_INTEGRATION".into(), "1".into())],
    }
}

fn windows_to_wsl_path(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    if normalized.len() >= 2 && normalized.as_bytes()[1] == b':' {
        let drive = normalized.as_bytes()[0].to_ascii_lowercase() as char;
        format!("/mnt/{drive}/{}", &normalized[3..])
    } else {
        normalized
    }
}

fn escape_ps_single(value: &str) -> String {
    value.replace('\'', "''")
}

fn escape_sh_single(value: &str) -> String {
    value.replace('\'', "'\\''")
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempTestDir(PathBuf);

    impl TempTestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("oterm-si-test-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&path).expect("create test temp dir");
            Self(path)
        }
    }

    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn writes_integration_assets() {
        let root = integration_root().expect("temp dir");
        write_integration_assets(&root).expect("write assets");
        assert!(root.join("oterm.ps1").is_file());
        assert!(root.join("oterm.bash").is_file());
    }

    #[test]
    fn maps_windows_path_for_wsl() {
        assert_eq!(
            windows_to_wsl_path(r"C:\Users\Filip\AppData\Local\Temp\oterm\oterm.bash"),
            "/mnt/c/Users/Filip/AppData/Local/Temp/oterm/oterm.bash"
        );
    }

    #[test]
    fn pwsh_launch_includes_integration_command() {
        let root = integration_root().expect("temp dir");
        let plan = launch_powershell(&root, "pwsh");
        assert!(plan.extra_args.iter().any(|arg| arg.contains("oterm.ps1")));
        assert!(plan.extra_args.iter().any(|arg| arg.contains("& { . ")));
    }

    #[test]
    fn ensure_private_dir_rejects_regular_file() {
        let dir = TempTestDir::new();
        let file_path = dir.0.join("not-a-dir");
        fs::write(&file_path, "data").expect("create regular file");
        assert!(ensure_private_dir(&file_path).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn integration_root_and_assets_are_user_private() {
        let root = integration_root().expect("temp dir");
        write_integration_assets(&root).expect("write assets");

        let euid = unsafe { libc::geteuid() };
        let parent = root.parent().expect("parent temp dir");
        assert_eq!(
            parent.file_name().and_then(|s| s.to_str()),
            Some(format!("oterm-{euid}").as_str())
        );

        for dir in [parent, root.as_path()] {
            let meta = fs::symlink_metadata(dir).expect("dir metadata");
            assert!(meta.is_dir());
            assert_eq!(meta.uid(), euid);
            assert_eq!(meta.mode() & 0o777, 0o700);
        }

        for file in [
            "oterm.bash",
            "oterm.ps1",
            "oterm.zsh",
            "oterm.fish",
            "oterm.cmd",
            "oterm.nu",
            "oterm.elv",
        ] {
            let meta = fs::symlink_metadata(root.join(file)).expect("asset metadata");
            assert!(meta.is_file());
            assert_eq!(meta.uid(), euid);
            assert_eq!(meta.mode() & 0o777, 0o600);
        }
    }

    #[cfg(unix)]
    #[test]
    fn ensure_private_dir_rejects_symlinks_and_permissive_modes() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = TempTestDir::new();
        let target = dir.0.join("real-dir");
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&target)
            .expect("create target dir");
        let link = dir.0.join("symlink-dir");
        symlink(&target, &link).expect("create symlink");
        assert!(ensure_private_dir(&link).is_err());

        let open_dir = dir.0.join("open-dir");
        fs::create_dir(&open_dir).expect("create open dir");
        fs::set_permissions(&open_dir, fs::Permissions::from_mode(0o755)).expect("set 0755");
        assert!(ensure_private_dir(&open_dir).is_err());
        assert_eq!(
            fs::symlink_metadata(&open_dir).unwrap().mode() & 0o777,
            0o755
        );
    }

    #[cfg(unix)]
    #[test]
    fn write_file_rejects_symlink_target() {
        use std::os::unix::fs::symlink;

        let dir = TempTestDir::new();
        let victim = dir.0.join("victim");
        fs::write(&victim, "original").expect("write victim");
        let link = dir.0.join("oterm.bash");
        symlink(&victim, &link).expect("create symlink");

        assert!(write_file(link, "tampered").is_err());
        assert_eq!(
            fs::read_to_string(&victim).expect("read victim"),
            "original"
        );
    }
}
