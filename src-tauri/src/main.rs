// One binary: the GUI and the CLI. It stays a console-subsystem program on Windows so CLI output
// works; `differ open` launches the GUI detached, without a console window.
fn main() {
    std::process::exit(differ_lib::cli::main());
}
