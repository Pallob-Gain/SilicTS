// uVM native desktop simulator. Project license not yet selected.
fn main() {
    if let Err(error) = run() {
        eprintln!("SilicTS simulator: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let options = uvm_simulator::options::Options::parse(std::env::args().skip(1))?;
    if options.help {
        println!("{}", uvm_simulator::options::Options::HELP);
        return Ok(());
    }
    if options.list_audio_devices {
        print!("{}", uvm_simulator::audio::list_devices()?);
        return Ok(());
    }
    // The application preview is painted with Cairo. Use GTK's software
    // compositor by default on Windows as well: the installed GPU backend can
    // stall when rendering a window snapshot. Keep explicit user selections.
    #[cfg(windows)]
    if std::env::var_os("GSK_RENDERER").is_none() {
        // Windows environment mutation is thread-safe; GTK and the simulator's
        // serial workers have not been initialized at this entry point.
        unsafe { std::env::set_var("GSK_RENDERER", "cairo") };
    }
    uvm_simulator::app::run(options)
}
