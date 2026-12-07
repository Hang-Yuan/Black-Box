// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Err(error) = blackbox_lib::enforce_debug_runtime_isolation() {
        eprintln!("{error}");
        std::process::exit(78);
    }

    let arguments: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(target_os = "macos")]
    if arguments.as_slice() == ["--codex-relay-maintain"] {
        match blackbox_lib::maintain_codex_relay() {
            Ok(value) => println!("{value}"),
            Err(error) => { eprintln!("{error}"); std::process::exit(1); }
        }
        return;
    }
    #[cfg(target_os = "macos")]
    if arguments.as_slice() == ["--codex-bridge-status"] {
        println!("{}", blackbox_lib::codex_connection_status());
        return;
    }
    #[cfg(target_os = "macos")]
    if arguments.first().is_some_and(|a| a == "--codex-desktop-relay-io") {
        if let Err(error) = blackbox_lib::run_codex_desktop_relay_io(&arguments[1..]) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    #[cfg(target_os = "macos")]
    if arguments.first().is_some_and(|a| a == "--codex-desktop-relay") {
        if let Err(error) = blackbox_lib::run_codex_desktop_relay(&arguments[1..]) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    if arguments.as_slice() == ["--conversation-mcp"] {
        if let Err(error) = blackbox_lib::run_conversation_mcp() {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    if arguments
        .first()
        .is_some_and(|value| value == "--compaction-hook")
    {
        if arguments.len() != 1 {
            eprintln!("--compaction-hook does not accept arguments");
            std::process::exit(1);
        }
        if let Err(error) = blackbox_lib::run_compaction_hook() {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    #[cfg(debug_assertions)]
    if arguments.len() == 1 && arguments[0] == "--debug-isolation-probe" {
        println!("Black Box Debug isolation contract accepted");
        return;
    }
    if arguments
        .first()
        .is_some_and(|value| value == "--auxiliary-model-hook")
    {
        if arguments.len() != 2 {
            eprintln!("--auxiliary-model-hook requires exactly one auxiliary model");
            std::process::exit(1);
        }
        if let Err(error) = blackbox_lib::run_auxiliary_model_hook(arguments[1].clone()) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    if arguments
        .first()
        .is_some_and(|value| value == "--time-context-hook")
    {
        if arguments.len() != 1 {
            eprintln!("--time-context-hook does not accept arguments");
            std::process::exit(1);
        }
        if let Err(error) = blackbox_lib::run_time_context_hook() {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    if arguments
        .first()
        .is_some_and(|value| value == "--identity-bootstrap-hook")
    {
        if arguments.len() != 1 {
            eprintln!("--identity-bootstrap-hook does not accept arguments");
            std::process::exit(1);
        }
        if let Err(error) = blackbox_lib::run_identity_bootstrap_hook() {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    if arguments
        .first()
        .is_some_and(|value| value == "--automation-tool")
    {
        match blackbox_lib::run_automation_cli(&arguments[1..]) {
            Ok(output) => {
                println!("{output}");
                return;
            }
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }
    blackbox_lib::run()
}
