//! Pins what the distributed `.app` carries for the in-app DSH plugin
//! installer: package source only, never `node_modules`, tests or spikes.

use std::path::Path;

use serde_json::{Value, json};

#[test]
fn tauri_conf_bundles_exactly_the_plugin_sources() {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let conf: Value =
        serde_json::from_str(&std::fs::read_to_string(manifest.join("tauri.conf.json")).unwrap())
            .unwrap();

    let mut expected = serde_json::Map::new();
    for plugin in [
        "dsh-bridge",
        "dsh-provider-claude-continuable",
        "dsh-provider-codex-continuable",
    ] {
        for file in ["package.json", "index.js", "cordis.patch.yml"] {
            let source = format!("../{plugin}/{file}");
            assert!(manifest.join(&source).is_file(), "missing {source}");
            expected.insert(source, json!(format!("dsh-plugins/{plugin}/{file}")));
        }
    }
    // `index.js` imports the control server, so the bridge needs this too.
    expected.insert(
        "../dsh-bridge/control/*.js".into(),
        json!("dsh-plugins/dsh-bridge/control/"),
    );

    assert_eq!(conf["bundle"]["resources"], Value::Object(expected));
}
