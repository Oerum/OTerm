fn main() -> std::io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    match args.next() {
        None => oterm_mcp_ipc::stdio::run(),
        Some(mode) if mode == "--agent-hook" => {
            if let Some(provider) = args.next().filter(|_| args.next().is_none()) {
                if let Some(provider) = provider.to_str() {
                    oterm_mcp_ipc::provider::run_hook(provider);
                }
            }
            Ok(())
        }
        Some(_) => Ok(()),
    }
}
