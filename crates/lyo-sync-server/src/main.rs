use clap::Parser;
use lyo_sync_server::{run_cli, Cli};

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    if let Err(error) = run_cli(cli).await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
