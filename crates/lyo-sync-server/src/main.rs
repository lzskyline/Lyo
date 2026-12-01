use clap::{Parser, Subcommand};
#[derive(Parser)]
#[command(name = "lyo-sync-server")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}
#[derive(Subcommand)]
enum Command {
    Serve,
    Account,
    Device,
    Health,
}
fn main() {
    let _ = Cli::parse();
}
