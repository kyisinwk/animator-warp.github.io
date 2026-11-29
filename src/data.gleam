//// The library of saved drawings. A drawing is a name and the source of its draw
//// function.

import examples
import gleam/dynamic/decode
import gleam/int
import gleam/json
import gleam/list

const storage_key = "animator_drawings"

const selected_key = "animator_selected_drawing"

// ── localStorage (data_ffi.mjs) ───────────────────────────────────────────────

/// The string stored in localStorage under key, or an Error if there isn't one.
@external(javascript, "./data_ffi.mjs", "storageGet")
pub fn storage_get(key: String) -> Result(String, Nil)

/// Store value in localStorage under key, replacing anything already there. If that
/// isn't possible, this logs the reason to the browser console.
@external(javascript, "./data_ffi.mjs", "storageSet")
pub fn storage_set(key: String, value: String) -> Nil

// ── The new-drawing prompt (data_ffi.mjs) ─────────────────────────────────────

/// Prompt the user to name a new drawing; "" (empty string) means they
/// cancelled or left it blank.
@external(javascript, "./data_ffi.mjs", "promptDrawingName")
pub fn prompt_drawing_name() -> String

// ── Library persistence & helpers ─────────────────────────────────────────────

/// Load the saved drawing library from localStorage, falling back to the
/// built-in examples if nothing valid is stored yet. Built-in examples that the
/// saved library is missing are added back at the end.
pub fn load_library() -> List(#(String, String)) {
  case storage_get(storage_key) {
    Error(Nil) -> examples.all
    Ok(raw) ->
      case json.parse(from: raw, using: library_decoder()) {
        Ok([_, ..] as drawings) -> add_missing_examples(drawings)
        _ -> examples.all
      }
  }
}

// The built-in examples whose names the library doesn't have, appended to it.
fn add_missing_examples(
  drawings: List(#(String, String)),
) -> List(#(String, String)) {
  let missing =
    list.filter(examples.all, fn(example) {
      !list.any(drawings, fn(entry) { entry.0 == example.0 })
    })
  list.append(drawings, missing)
}

/// Save the drawing library to localStorage as JSON.
pub fn save_library(drawings: List(#(String, String))) -> Nil {
  let encoded =
    json.array(drawings, of: fn(entry) {
      let #(name, source) = entry
      json.object([
        #("name", json.string(name)),
        #("source", json.string(source)),
      ])
    })
    |> json.to_string
  storage_set(storage_key, encoded)
}

/// Load the last selected drawing from localStorage if it still exists in the
/// library; otherwise return the first drawing in the library.
pub fn load_selected(
  drawings: List(#(String, String)),
  fallback: #(String, String),
) -> #(String, String) {
  case storage_get(selected_key) {
    Ok(name) ->
      case list.key_find(drawings, name) {
        Ok(source) -> #(name, source)
        Error(Nil) ->
          case drawings {
            [first, ..] -> first
            [] -> fallback
          }
      }
    Error(Nil) ->
      case drawings {
        [first, ..] -> first
        [] -> fallback
      }
  }
}

/// Save the currently selected drawing name to localStorage.
pub fn save_selected(name: String) -> Nil {
  storage_set(selected_key, name)
}

fn library_decoder() -> decode.Decoder(List(#(String, String))) {
  let entry_decoder = {
    use name <- decode.field("name", decode.string)
    use source <- decode.field("source", decode.string)
    decode.success(#(name, source))
  }
  decode.list(entry_decoder)
}

/// Replace the source of the named drawing in place.
pub fn update_source(
  drawings: List(#(String, String)),
  name: String,
  source: String,
) -> List(#(String, String)) {
  list.map(drawings, fn(entry) {
    case entry.0 == name {
      True -> #(name, source)
      False -> entry
    }
  })
}

/// Return a name not already in drawings, appending a number if needed.
pub fn unique_name(drawings: List(#(String, String)), base: String) -> String {
  case list.key_find(drawings, base) {
    Error(Nil) -> base
    Ok(_) -> unique_name_suffix(drawings, base, 2)
  }
}

fn unique_name_suffix(
  drawings: List(#(String, String)),
  base: String,
  n: Int,
) -> String {
  let candidate = base <> "_" <> int.to_string(n)
  case list.key_find(drawings, candidate) {
    Error(Nil) -> candidate
    Ok(_) -> unique_name_suffix(drawings, base, n + 1)
  }
}
