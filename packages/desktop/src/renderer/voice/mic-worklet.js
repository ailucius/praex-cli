// Hands the microphone's samples to the page. Plain JavaScript: an audio worklet file is loaded as it is.
registerProcessor(
  "praex-mic",
  class extends AudioWorkletProcessor {
    process(inputs) {
      const samples = inputs[0]?.[0]
      if (samples) this.port.postMessage(samples.slice())
      return true
    }
  },
)
