# ES3C28P audio example

This example uses the board's ES8311 codec to play a short quiet 440 Hz tone, mute the speaker, capture about half a second of analog-microphone PCM, and report the byte count/sampled peak before closing the device.

```powershell
npm run build:audio
npm run upload:audio
```

The canonical target is `ES3C28P`, native USB console and COM46. Connect a compatible speaker to the board's speaker connector to hear playback. No display, Wi-Fi or filesystem is selected.

`npm run sim:audio` checks the same SDK flow with simulated silence and a playback sink. It cannot prove acoustic quality. See the [audio guide](../../docs/audio-guide.md) for the API, verified pin directions, native package selection, DMA completion semantics and limitations.
