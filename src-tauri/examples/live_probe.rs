//! QA helper: print the live merged snapshot using the same modules as the app.
//! Run: cargo run --manifest-path src-tauri/Cargo.toml --example live_probe

#[path = "../src/models.rs"]
mod models;
#[path = "../src/bridge_reader.rs"]
mod bridge_reader;
#[path = "../src/collector.rs"]
mod collector;
#[path = "../src/aggregator.rs"]
mod aggregator;
#[path = "../src/settings.rs"]
mod settings;

fn main() {
    let now = bridge_reader::now_ms();
    let cfg = models::Settings::default();
    let state_path = bridge_reader::expand_tilde(&cfg.dsh_state_path);
    let bridge = bridge_reader::read_bridge_state(&state_path, now);
    let external = collector::collect(now);

    println!(
        "bridge path={} exists={} online={} heartbeat_age_ms={:?}",
        state_path.display(),
        state_path.exists(),
        bridge.online,
        bridge.heartbeat_age_ms
    );
    println!(
        "external processes={} sessions={}",
        external.processes.len(),
        external.sessions.len()
    );
    for lm in &external.lane_models {
        println!("  lane_model {} => {:?}/{:?}", lm.lane_id, lm.model.provider, lm.model.model);
    }
    for p in &external.processes {
        println!(
            "  process pid={} kind={} profile={:?} elapsed_ms={} command={}",
            p.pid, p.kind, p.profile, p.elapsed_ms, p.command
        );
    }
    for s in external.sessions.iter().take(5) {
        println!(
            "  session provider={} profile={:?} id={} model={:?} title={:?} active={}",
            s.provider, s.profile, s.id, s.model, s.task_title, s.active
        );
    }

    let snapshot = aggregator::build_snapshot(now, bridge.state.as_ref(), bridge.online, &external, &cfg);
    println!(
        "summary={:?} generatedAt={}",
        snapshot.summary, snapshot.generated_at
    );
    for node in &snapshot.nodes {
        println!(
            "  node {:<16} status={:<8} active={} runs={} procs={} lastOutcome={:?} lastError={:?}",
            node.id,
            node.status,
            node.active_count,
            node.active_runs.len(),
            node.active_processes.len(),
            node.last_outcome,
            node.last_error.as_ref().map(|e| e.message.clone())
        );
        for p in &node.active_processes {
            println!("      proc pid={} kind={} profile={:?}", p.pid, p.kind, p.profile);
        }
        for r in &node.active_runs {
            println!(
                "      run {} task={:?} model={:?} session={}",
                r.run_id, r.task_title, r.model, r.session_id
            );
        }
    }
    println!("activeItems={}", snapshot.active_items.len());
    for item in &snapshot.active_items {
        println!(
            "  active {:<10} node={:<14} kind={:<8} title={:?} elapsedMs={} model={:?}",
            item.id, item.node_id, item.kind, item.title, item.elapsed_ms, item.model
        );
    }
}
