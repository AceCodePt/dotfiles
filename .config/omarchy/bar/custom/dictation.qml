import QtQuick
import Quickshell
import qs.Commons
import qs.Ui

// A Voxtype dictation indicator: a microphone while the daemon records,
// streams or transcribes, and nothing at all otherwise. This is the bar
// equivalent of the floating Voxtype OSD, disabled in the Voxtype config.
Item {
  id: root

  property var bar: null
  property string moduleName: "dictation"
  property var settings: ({})

  // Voxtype writes "idle", "recording", "streaming" or "transcribing" here.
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

  // Voxtype creates its state file only on the first state change, and removes
  // it when the service stops. Re-read the file so a fresh one is noticed.
  Timer {
    interval: 300
    running: true
    repeat: true
    onTriggered: stateFile.reread()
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
