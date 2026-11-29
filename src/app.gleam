//// Animator -- an application for program-generated drawings.

import builtins
import data
import drawing
import editor
import errors
import examples
import gleam/float
import gleam/int
import gleam/list
import gleam/option.{type Option, None, Some}
import gleam/result
import lustre
import lustre/attribute as attr
import lustre/effect.{type Effect}
import lustre/element.{type Element}
import lustre/element/html
import lustre/event
import parser
import render
import shape.{type Path}

/// Your app's public address, once you've deployed it in Problem 13, such as
/// "https://your-username.github.io/animator/".
pub const public_url = "https://kyisinwk.github.io/animator-warp.github.io/"

/// Set to True if you would like your app's URL included in the course gallery.
pub const include_app_in_gallery = False

/// A link to your video from Problem 14, which anyone with the link can watch.
pub const video_url = ""

/// Set to True if you would like your video included in the course gallery.
pub const include_video_in_gallery = False

const default_code = "fn draw(shape_slider: Int) -> List(Path) {\n  [Path(Line(Point(0, 0), Point(100, 100)), 0, 10, 2)]\n}\n"

const stroke_color = "#e8d8b0"

const default_shape_slider = 50

const default_speed = 1.0

// ── Model ──────────────────────────────────────────────────────────────────────

pub type Model {
  Model(
    // Saved drawings: #(name, source).
    drawings: List(#(String, String)),
    // Name of the currently selected drawing.
    current_name: String,
    // The code in the editor.
    source: String,
    // Whether the code editor is shown.
    code_open: Bool,
    // Parse or evaluation error for the current code, if any.
    error: Option(String),
    // Input passed to draw(shape_slider).
    shape_slider: Int,
    // Playback speed multiplier (negative plays backward).
    speed: Float,
    // Whether playback is currently paused.
    paused: Bool,
  )
}

pub type Msg {
  SetCode(String)
  SetShapeSlider(String)
  SetSpeed(String)
  TogglePause
  Restart
  SelectDrawing(String)
  ResetTemplate
  ResetWarp

  // Layout controls
  ToggleCode
}

// ── Init ───────────────────────────────────────────────────────────────────────

pub fn init(_flags: Nil) -> #(Model, Effect(Msg)) {
  let drawings = data.load_library()
  let #(initial_name, initial_source) =
    data.load_selected(drawings, #("default", default_code))
  #(
    Model(
      drawings: drawings,
      current_name: initial_name,
      source: initial_source,
      code_open: True,
      error: None,
      shape_slider: default_shape_slider,
      speed: default_speed,
      paused: False,
    ),
    // Effects that happen automatically at the start go here.
    effect.batch([
      editor.mount(initial_source, SetCode),
      speed_effect(default_speed),
      effect.from(fn(dispatch) { dispatch(SetCode(initial_source)) }),
    ]),
  )
}

// Parse and evaluate a draw function at the given shape-slider value, returning
// the rendered paths on success, or a human-readable message on failure.
fn run_source(shape_slider: Int, source: String) -> Result(List(Path), String) {
  case parser.parse_program(source, builtins.global_frame()) {
    Error(msg) -> Error(msg)
    Ok(program) ->
      drawing.try_draw(shape_slider, program)
      // Convert Error(EvalError) to Error(String) with a useful error message.
      |> result.map_error(errors.error_message)
  }
}

fn draw_effect(paths: List(Path)) -> Effect(Msg) {
  let render_paths =
    list.map(paths, fn(path) { render.render_path(path, stroke_color) })
  effect.from(fn(_dispatch) { render.set_drawing(render_paths) })
}

fn speed_effect(rate: Float) -> Effect(Msg) {
  effect.from(fn(_dispatch) { render.set_speed(rate) })
}

fn restart_effect() -> Effect(Msg) {
  effect.from(fn(_dispatch) { render.reset_clock() })
}

fn reset_warp_effect() -> Effect(Msg) {
  effect.from(fn(_dispatch) { render.reset_warp() })
}

fn save_library_effect(drawings: List(#(String, String))) -> Effect(Msg) {
  effect.from(fn(_dispatch) { data.save_library(drawings) })
}

fn save_selected_effect(name: String) -> Effect(Msg) {
  effect.from(fn(_dispatch) { data.save_selected(name) })
}

fn parse_number(text: String) -> Result(Float, Nil) {
  case float.parse(text) {
    Ok(f) -> Ok(f)
    Error(Nil) -> int.parse(text) |> result.map(int.to_float)
  }
}

fn eval_and_update(model: Model) -> #(Model, Effect(Msg)) {
  case run_source(model.shape_slider, model.source) {
    // Parsed and evaluated: send the paths to the canvas.
    Ok(paths) -> #(Model(..model, error: None), draw_effect(paths))
    // Broken (parse or evaluation): show the error and keep the last valid drawing.
    Error(msg) -> #(Model(..model, error: Some(msg)), effect.none())
  }
}

fn switch_to_drawing(
  model: Model,
  name: String,
  source: String,
) -> #(Model, Effect(Msg)) {
  let #(next_model, draw_eff) =
    eval_and_update(Model(..model, current_name: name, source: source))
  #(
    next_model,
    effect.batch([
      editor.mount(source, SetCode),
      restart_effect(),
      // The warp was dragged on the previous drawing, so it doesn't carry over.
      reset_warp_effect(),
      save_selected_effect(name),
      draw_eff,
    ]),
  )
}

// ── Update ─────────────────────────────────────────────────────────────────────

pub fn update(model: Model, msg: Msg) -> #(Model, Effect(Msg)) {
  case msg {
    ToggleCode -> #(Model(..model, code_open: !model.code_open), effect.none())

    Restart -> #(model, restart_effect())

    ResetWarp -> #(model, reset_warp_effect())

    TogglePause -> {
      let next_paused = !model.paused
      let effective_speed = case next_paused {
        True -> 0.0
        False -> model.speed
      }
      #(Model(..model, paused: next_paused), speed_effect(effective_speed))
    }

    SetShapeSlider(raw) ->
      case int.parse(raw) {
        Ok(value) -> eval_and_update(Model(..model, shape_slider: value))
        Error(Nil) -> #(model, effect.none())
      }

    SetSpeed(raw) ->
      case parse_number(raw) {
        Ok(rate) -> #(
          Model(..model, speed: rate, paused: False),
          speed_effect(rate),
        )
        Error(Nil) -> #(model, effect.none())
      }

    SelectDrawing(name) ->
      case list.key_find(model.drawings, name) {
        Ok(source) -> switch_to_drawing(model, name, source)
        Error(Nil) -> #(model, effect.none())
      }

    ResetTemplate ->
      case list.key_find(examples.all, model.current_name) {
        Ok(original) -> {
          let next_drawings =
            data.update_source(model.drawings, model.current_name, original)
          let #(next_model, switch_eff) =
            switch_to_drawing(
              Model(..model, drawings: next_drawings),
              model.current_name,
              original,
            )
          #(
            next_model,
            effect.batch([switch_eff, save_library_effect(next_drawings)]),
          )
        }
        Error(Nil) -> #(model, effect.none())
      }

    // After each keystroke in the editor, evaluate user code, save it, and report errors.
    SetCode(text) -> {
      let changed = text != model.source
      let next_drawings = case changed {
        True -> data.update_source(model.drawings, model.current_name, text)
        False -> model.drawings
      }
      let #(next_model, draw_eff) =
        eval_and_update(Model(..model, source: text, drawings: next_drawings))
      let eff = case changed {
        True -> effect.batch([draw_eff, save_library_effect(next_drawings)])
        False -> draw_eff
      }
      #(next_model, eff)
    }
  }
}

// ── View ──────────────────────────────────────────────────────────────────
//
// Two side-by-side panes: the code editor on the left and its rendered output on
// the right. The code column can be hidden to expand the right pane.

pub fn view(model: Model) -> Element(Msg) {
  let app_class = case model.code_open {
    True -> "app"
    False -> "app code-hidden"
  }
  // The code column still exists even when hidden (CSS collapses it) so the
  // mounted CodeMirror editor keeps its state across show/hide.
  html.div([attr.class(app_class)], [
    html.div([attr.class("code-col")], [
      editor.view_panel(ToggleCode),
      view_error(model),
    ]),
    view_anim(model),
  ])
}

fn view_error(model: Model) -> Element(Msg) {
  case model.error {
    None -> element.none()
    Some(msg) ->
      html.div([attr.class("error-banner"), attr.attribute("role", "alert")], [
        html.pre([attr.class("error-text")], [html.text(msg)]),
      ])
  }
}

fn view_anim(model: Model) -> Element(Msg) {
  html.div([attr.class("anim-col")], [
    html.div([attr.class("canvas-area")], [
      view_reveal_code(model),
      html.canvas([attr.id("animation-canvas"), attr.class("canvas")]),
    ]),
    view_controls(model),
  ])
}

fn view_controls(model: Model) -> Element(Msg) {
  let pause_label = case model.paused {
    True -> "▶ Play"
    False -> "⏸ Pause"
  }
  let can_reset_template = case list.key_find(examples.all, model.current_name) {
    Ok(original) -> model.source != original
    Error(Nil) -> False
  }
  html.div([attr.class("controls-bar")], [
    html.div([attr.class("library-controls")], [
      html.select(
        [
          attr.class("drawing-select"),
          attr.attribute("data-test-id", "drawing-select"),
          attr.value(model.current_name),
          event.on_change(SelectDrawing),
        ],
        list.map(model.drawings, fn(entry) {
          let #(name, _) = entry
          html.option(
            [attr.value(name), attr.selected(name == model.current_name)],
            name,
          )
        }),
      ),
      html.button(
        [
          attr.class("icon-btn"),
          attr.attribute("title", "Reset this template to its original code"),
          attr.disabled(!can_reset_template),
          event.on_click(ResetTemplate),
        ],
        [html.text("Reset code")],
      ),
    ]),
    html.div([attr.class("playback-buttons")], [
      html.button(
        [
          attr.class("icon-btn"),
          attr.attribute("title", "Play or pause animation"),
          event.on_click(TogglePause),
        ],
        [html.text(pause_label)],
      ),
      html.button(
        [
          attr.class("icon-btn"),
          attr.attribute("title", "Replay animation"),
          event.on_click(Restart),
        ],
        [html.text("↺ Replay")],
      ),
      html.button(
        [
          attr.class("icon-btn"),
          attr.attribute("title", "Remove all warps from the drawing"),
          event.on_click(ResetWarp),
        ],
        [html.text("Reset warp")],
      ),
    ]),
    html.label([attr.class("slider-control")], [
      html.span([attr.class("slider-label")], [html.text("Shape")]),
      html.input([
        attr.type_("range"),
        attr.attribute("data-test-id", "shape-slider"),
        attr.min("0"),
        attr.max("100"),
        attr.step("1"),
        attr.value(int.to_string(model.shape_slider)),
        event.on_input(SetShapeSlider),
      ]),
      html.span([attr.class("slider-value")], [
        html.text(int.to_string(model.shape_slider)),
      ]),
    ]),
    html.label([attr.class("slider-control")], [
      html.span([attr.class("slider-label")], [html.text("Speed")]),
      html.input([
        attr.type_("range"),
        attr.attribute("data-test-id", "speed-slider"),
        attr.min("-3"),
        attr.max("3"),
        attr.step("0.25"),
        attr.value(float.to_string(model.speed)),
        event.on_input(SetSpeed),
      ]),
      html.span([attr.class("slider-value")], [
        html.text(float.to_string(model.speed) <> "x"),
      ]),
    ]),
  ])
}

// The button that brings the code column back, overlaid on the top-left of the
// right pane. Nothing is rendered while the column is already showing (its own
// header holds the button that hides it).
fn view_reveal_code(model: Model) -> Element(Msg) {
  case model.code_open {
    True -> element.none()
    False ->
      html.button(
        [
          attr.class("icon-btn reveal-code"),
          attr.attribute("title", "Show code"),
          event.on_click(ToggleCode),
        ],
        [html.text("⟩")],
      )
  }
}

// ── Main ───────────────────────────────────────────────────────────────────────

pub fn main() -> Nil {
  let app = lustre.application(init, update, view)
  let assert Ok(_) = lustre.start(app, "#app", Nil)
  Nil
}
