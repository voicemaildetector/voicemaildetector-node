// node examples/detect-file.mjs call.wav
// Sends a whole recording and prints the verdict. A WAV carries its own format.
import {VoicemailDetector} from 'voicemaildetector'

const vd = new VoicemailDetector()
const result = await vd.detect(process.argv[2])
console.log(result.verdict, result.results)
