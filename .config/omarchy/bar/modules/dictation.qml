import QtQuick
import Quickshell
import qs.Commons
import qs.Ui

// A Voxtype dictation indicator: a microphone while the daemon records or
// transcribes, and nothing at all otherwise. This is the bar equivalent of the
// floating Voxtype OSD, which is disabled in ~/.config/voxtype/config.toml.
Item {
  id: root

  property var bar: null
  property string moduleName: "dictation"
  property var settings: ({})

  // Voxtype writes "idle", "recording", "streaming" or "transcribing" here
  // whenever its state changes. WatchedFile reads it synchronously and follows
  // the file, so the icon appears the moment the daemon starts a take.
  readonly property string voxtypeState: (stateFile.text || "").trim()
  readonly property bool streaming: voxtypeState === "streaming"
  readonly property bool recording: voxtypeState === "recording"
  readonly property bool transcribing: voxtypeState === "transcribing"
  readonly property bool dictating: recording || streaming || transcribing

  visible: dictating
  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  WatchedFile {
    id: stateFile
    path: (Quickshell.env("XDG_RUNTIME_DIR") || "") + "/voxtype/state"
  }

  BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: "󰍬"
    active: root.recording || root.streaming
    useActiveColor: true
    dimmed: root.transcribing
    tooltipText: root.streaming
      ? "Streaming live — press Super+D to stop"
      : root.recording
        ? "Recording — press Super+D to stop"
        : "Transcribing…"
    onPressed: function(b) {
      if (!root.bar) return
      root.bar.run(b === Qt.MiddleButton ? "voxtype record cancel" : "voxtype record stop")
    }
  }
}
