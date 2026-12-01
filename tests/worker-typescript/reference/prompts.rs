use std::io::{self, Read, Write};
use minijinja::{Environment, UndefinedBehavior};
use serde_json::{Value, json};
const MAX_TEXT: usize = 256 * 1024;
struct Bounded(Vec<u8>);
impl Write for Bounded {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.0.len().saturating_add(bytes.len()) > MAX_TEXT { return Err(io::Error::other("prompt output exceeds limit")); }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> { Ok(()) }
}
fn render(case: &Value) -> Value {
    let mut env = Environment::new();
    env.set_undefined_behavior(UndefinedBehavior::Strict);
    env.set_fuel(Some(100_000));
    let source = case["source"].as_str().unwrap();
    if source.len() > MAX_TEXT { return json!({"status":503,"code":"prompt_registry_invalid"}); }
    let template = match env.template_from_str(source) {
        Ok(template) => template,
        Err(_) => return json!({"status":503,"code":"prompt_registry_invalid"}),
    };
    let mut output = Bounded(Vec::new());
    match template.render_captured_to(minijinja::value::Serde(case["values"].clone()), &mut output) {
        Ok(_) => json!({"status":200,"text":String::from_utf8(output.0).unwrap()}),
        Err(_) => json!({"status":400,"code":"invalid_prompt_variables"}),
    }
}
fn main() {
    let mut input = String::new(); io::stdin().read_to_string(&mut input).unwrap();
    let cases: Vec<Value> = serde_json::from_str(&input).unwrap();
    let results: Vec<Value> = cases.iter().map(|case| json!({"id":case["id"],"source":case["source"],"values":case["values"],"expected":render(case)})).collect();
    println!("{}", serde_json::to_string_pretty(&results).unwrap());
}
