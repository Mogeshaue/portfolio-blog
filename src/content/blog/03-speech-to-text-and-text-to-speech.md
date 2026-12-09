---
title: "How a Voice Agent Listens and Talks: Speech-to-Text and Text-to-Speech From Scratch"
summary: 'What actually happens between "the caller speaks" and "the agent answers", explained from sound waves up, with the mistakes we made building a phone agent.'
date: "2026-10-20"
tags: ["voice-ai", "speech-to-text", "text-to-speech", "audio", "azure"]
draft: false
---

> **Who this is for:** developers building (or curious about) voice bots and phone agents. No audio or machine-learning background needed.\
> **Reading time:** about 25 minutes.\
> **What you'll learn:** what digital audio really is, how speech-to-text (STT) turns sound into words, how text-to-speech (TTS) turns words back into sound, how a bot decides when you've finished talking, why phone calls are harder than browser demos, and a checklist of best practices.

---

## The setup

We built a voice agent that answers the phone. A typical call: an employee rings, the agent asks for their phone number, verifies them with a one-time code, and then unlocks their account or sends a password reset link.

In the browser demo, it felt great. On a real phone line, callers kept getting interrupted halfway through their phone number. One call went like this (digits masked):

```text
CALLER> ###.
AGENT>  I only heard ### so far. Please say the full 10-digit phone number.
CALLER> #######.
AGENT>  I have ### and #######. Please say the full phone number one more time.
CALLER> ###.
AGENT>  I only have part of the number. Please say all 10 digits together, slowly.
```

Nothing was "broken". The speech recognizer heard every digit correctly. The problem was **when** it decided the caller had finished speaking. To understand that, and the other choices that make or break a voice agent, let's start from the beginning.

---

## Part 1: The big picture

Here's the path of one phone call through our system:

[![Diagram: Part 1: The big picture (1 of 2)](/diagrams/03-speech-to-text-and-text-to-speech/01-part-1-the-big-picture.svg)](/diagrams/03-speech-to-text-and-text-to-speech/01-part-1-the-big-picture.svg)

1. The phone network carries the call to **Azure Communication Services (ACS)**, which streams the caller's audio to our backend over a WebSocket, and plays back whatever audio we send.
2. **STT** turns the caller's audio into text.
3. An **LLM** (the agent's brain) decides what to say and calls tools such as "look up this phone number".
4. **TTS** turns the reply into audio, which goes back to the caller.

This is called a **cascade**: three separate models in a row. There's a newer alternative, **speech-to-speech**, where one "realtime" model listens to audio and speaks audio directly.

[![Diagram: Part 1: The big picture (2 of 2)](/diagrams/03-speech-to-text-and-text-to-speech/02-part-1-the-big-picture.svg)](/diagrams/03-speech-to-text-and-text-to-speech/02-part-1-the-big-picture.svg)

| | Cascade | Speech-to-speech (realtime) |
|---|---|---|
| Latency | Higher: three hops | Lower: one model |
| Naturalness | Good | Better: hears tone, can laugh, handles interruptions smoothly |
| Control | High: you see the text, can choose any LLM and any voice | Less: fewer voices, the model decides more |
| Debugging | Easy: every step has text you can log | Harder |
| Cost | Usually lower | Usually higher |
| Good fit | Structured flows: identity checks, forms, digits | Open-ended conversation |

Our platform supports both. Phone calls run in cascade mode, because the password-reset flow is structured and we want to see (and test) every step. The rest of this post focuses on the cascade, since its parts are where most of the decisions live.

---

## Part 2: What digital audio actually is

Sound is air pressure going up and down. A microphone turns that into a voltage, and a computer measures the voltage many times a second. Each measurement is a **sample**.

```text
 pressure
   ▲        .-.         .-.
   │      .'   '.     .'   '.
 ──┼─────'───────'───'───────'────►  time
   │  |  |  |  |  |  |  |  |  |
      samples (measured at a fixed rate)
```

Three numbers describe raw digital audio:

| Term | Meaning | Typical values |
|---|---|---|
| **Sample rate** | Measurements per second | 8,000 Hz (old phone), 16,000 Hz (speech), 24,000 / 48,000 Hz (high quality) |
| **Bit depth** | Size of each measurement | 16-bit |
| **Channels** | Mono or stereo | Mono for speech |

Raw, uncompressed samples are called **PCM**. Quick arithmetic you'll use all the time:

```text
16,000 samples/s × 2 bytes (16-bit) × 1 channel = 32,000 bytes per second
A 20 ms frame = 320 samples = 640 bytes
```

Audio is streamed in small **frames** (often 20 ms) so that each side can start working before the speaker has finished.

### Why phone audio is harder

The traditional phone network carries **narrowband** audio: roughly 300 to 3,400 Hz, historically sampled at 8 kHz and compressed with a codec like G.711. ACS hands us 16 kHz PCM, but the *content* is still phone quality: missing high frequencies (so "s" and "f" sound alike), plus compression, packet loss on mobiles, background noise and speakerphone echo.

So **test on real phone calls, not just in the browser.** Our own numbers: in the browser, about 17% of sessions where someone gave a phone number had it cut into pieces. On the phone it was **55%**.

---

## Part 3: How speech-to-text works

### 3.1 From sound to words

[![Diagram: 3.1 From sound to words](/diagrams/03-speech-to-text-and-text-to-speech/03-3-1-from-sound-to-words.svg)](/diagrams/03-speech-to-text-and-text-to-speech/03-3-1-from-sound-to-words.svg)

1. **Features.** The audio is converted into a **spectrogram**: a picture of which frequencies are loud at each moment. Speech sounds have recognizable shapes in it.
2. **Neural model.** A large neural network (today usually a transformer-style model trained on enormous amounts of speech) maps those shapes to the most likely words. It considers both "what does this sound like?" and "what would a person likely say here?". The second part is why context words help so much.
3. **Formatting.** The raw output is lowercase words ("my number is four one six"). **Inverse text normalization (ITN)** turns it into readable text: "My number is 416." Azure can return several forms: lexical (raw words), ITN, masked ITN (profanity hidden) and display.

### 3.2 Streaming: partial and final results

In a conversation, STT runs **continuously** on the live stream and produces two kinds of result:

- **Partial** ("recognizing"): a running guess that can change as more audio arrives.
- **Final** ("recognized"): a finished phrase that won't change anymore.

What decides when a phrase is final? Mostly **silence**. The recognizer uses **voice activity detection (VAD)** to tell speech from non-speech. When it hears silence longer than the **segmentation silence timeout**, it closes the phrase and sends a final result.

### 3.3 Back to our bug

Our recognizer's segmentation silence timeout was **500 ms**. That's half a second.

People read phone numbers in groups: "four one six ... five five five ... zero one two three". The pause between groups is often longer than half a second, especially on a mobile line with a little jitter. So each group became its own **final result**. Each final result became a **turn**, and the LLM politely answered every fragment.

[![Diagram: 3.3 Back to our bug](/diagrams/03-speech-to-text-and-text-to-speech/04-3-3-back-to-our-bug.svg)](/diagrams/03-speech-to-text-and-text-to-speech/04-3-3-back-to-our-bug.svg)

The browser hid this, because people at a desk speak more fluidly into a good microphone.

We found two more problems while digging:

- **Language detection on every call.** The recognizer was set to **continuously detect** among seven candidate languages. Every extra candidate gives the model more ways to be wrong and adds latency. If your line is English, say so. If you really need several languages, keep the list short, or route by phone number (an English line and a French line).
- **Recycled settings.** To save start-up time, we keep a **pool** of pre-warmed recognizers. A browser test session wrote its own settings (800 ms timeout, English only) onto a pooled recognizer. When the session ended, the recognizer went back into the pool **still carrying those settings**, and the next phone call inherited them. So the behaviour depended on which recognizer you happened to get. **If you pool anything, reset every piece of per-session state when you return it.**

### 3.4 The knobs that matter (Azure Speech)

| Setting | What it does | Advice |
|---|---|---|
| Recognition language | Which language model to use | Set it explicitly (`en-CA`, `fr-CA`) when you know it |
| Language identification | Detect the language at the start, or continuously | Only if you need it, with a short candidate list |
| **Segmentation silence timeout** | Silence that ends a phrase (100 to 5,000 ms) | Longer for numbers and addresses (around 1,000 to 1,500 ms), shorter for snappy yes/no questions. Consider changing it per question. |
| Semantic segmentation | End phrases by "does this sound finished?", not only by silence | Worth testing for natural speech; check which languages and modes support it |
| Initial silence timeout | How long to wait for the caller to start talking | Long enough for people looking for a card or a code |
| **Phrase list** | Bias recognition towards words you expect | Product names, internal jargon, people's names |
| Custom Speech | Train on your own audio and text | When phrase lists aren't enough (accents, heavy jargon) |
| Diarization | Label who is speaking | Multi-speaker calls, transcripts |
| Profanity option | Mask, remove or keep profanity | Usually mask |

A minimal recognizer for a phone stream, with the Azure Speech SDK for Python:

```python
import azure.cognitiveservices.speech as speechsdk

# In production we authenticate with a managed identity instead of a key.
speech_config = speechsdk.SpeechConfig(subscription=SPEECH_KEY, region="canadacentral")
speech_config.speech_recognition_language = "en-CA"

# Wait 1.2 s of silence before closing a phrase (better for digit groups).
speech_config.set_property(
    speechsdk.PropertyId.Speech_SegmentationSilenceTimeoutMs, "1200"
)

# Tell the SDK exactly what raw audio we'll push: 16 kHz, 16-bit, mono PCM.
fmt = speechsdk.audio.AudioStreamFormat(
    samples_per_second=16000, bits_per_sample=16, channels=1
)
push_stream = speechsdk.audio.PushAudioInputStream(stream_format=fmt)
audio_config = speechsdk.audio.AudioConfig(stream=push_stream)

recognizer = speechsdk.SpeechRecognizer(
    speech_config=speech_config, audio_config=audio_config
)

# Bias towards words our callers actually say.
phrases = speechsdk.PhraseListGrammar.from_recognizer(recognizer)
for phrase in ["unlock my account", "reset my password", "one-time code"]:
    phrases.addPhrase(phrase)

recognizer.recognizing.connect(lambda e: print("partial:", e.result.text))
recognizer.recognized.connect(lambda e: print("final:  ", e.result.text))
recognizer.start_continuous_recognition()

# Then, for every audio frame that arrives from the call:
#     push_stream.write(frame_bytes)
```

### 3.5 Don't make people say digits if they can type them

For numbers, the most reliable "speech recognition" is no speech at all. Phones have a keypad, and keypad tones (**DTMF**) are recognized perfectly. Offer it: "You can say your number or type it on your keypad." Then make sure your system really listens for it. In our first version, keypad digits were silently ignored. Test it.

---

## Part 4: How text-to-speech works

### 4.1 From text to sound

[![Diagram: 4.1 From text to sound](/diagrams/03-speech-to-text-and-text-to-speech/05-4-1-from-text-to-sound.svg)](/diagrams/03-speech-to-text-and-text-to-speech/05-4-1-from-text-to-sound.svg)

1. **Text normalization** decides how to *say* the text. Is "Dr." Doctor or Drive? Is "2025" twenty twenty-five or two thousand twenty-five? Is "416-555-0123" a phone number (read digit by digit) or a sum?
2. **Pronunciation** converts words into **phonemes**, the individual sounds of a language. Unusual names are where this goes wrong.
3. **Prosody** is the music of speech: which words to stress, where to pause, whether the pitch rises at the end of a question.
4. A **neural acoustic model** predicts what that should sound like, as a spectrogram.
5. A **neural vocoder** turns the spectrogram into an actual waveform you can play.

Modern "neural voices" do these steps with large neural models, which is why they sound so much better than the robotic voices of ten years ago.

### 4.2 Controlling it with SSML

Plain text leaves every decision to the engine. **SSML** (Speech Synthesis Markup Language) lets you steer it:

```xml
<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis"
       xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="en-US">
  <voice name="en-US-JennyMultilingualNeural">
    <mstts:express-as style="chat">
      <prosody rate="+3%">
        Thanks. I found an account for
        <say-as interpret-as="telephone">416-555-0123</say-as>.
        <break time="300ms"/>
        I'm sending a code to your email now.
      </prosody>
    </mstts:express-as>
  </voice>
</speak>
```

| Element | Use it for |
|---|---|
| `voice` | Pick the voice (and language) |
| `prosody` | Speed (`rate`), `pitch` and `volume` |
| `break` | A deliberate pause |
| `say-as` | How to read numbers, dates, phone numbers, spelled-out characters |
| `phoneme` / lexicon | Exact pronunciation of names and jargon |
| `mstts:express-as` | Speaking style, e.g. chat, customer service (voice-dependent) |

Our agent uses a "chat" style and speaks about 3% faster than default, which sounded more natural for short conversational turns.

### 4.3 Output format: a small detail that makes noise

The engine can return audio in many formats. Two families matter here:

- **RIFF** formats include a **WAV header**: a small block of metadata at the start of the file.
- **Raw** formats are just the PCM samples.

When you're streaming into a phone call that expects raw PCM, use a **raw** format that matches the call's sample rate (for us, `Raw16Khz16BitMonoPcm`). Push a WAV header into a raw stream and the caller hears it as a click, or worse.

```python
speech_config.set_speech_synthesis_output_format(
    speechsdk.SpeechSynthesisOutputFormat.Raw16Khz16BitMonoPcm
)
synthesizer = speechsdk.SpeechSynthesizer(speech_config=speech_config, audio_config=None)

# Stream audio chunks as soon as they're ready, instead of waiting for the whole reply.
synthesizer.synthesizing.connect(lambda e: send_to_call(e.result.audio_data))
synthesizer.speak_ssml_async(ssml).get()
```

### 4.4 Speed: don't wait for the whole paragraph

The time that matters to a caller is **time to first sound**. Three habits cut it down:

1. **Speak sentence by sentence.** Don't wait for the LLM to finish its whole answer. As soon as the first sentence is complete, send it to TTS, and synthesize the next while the first is playing.
2. **Stream the audio out** as chunks arrive (the `synthesizing` event above), rather than waiting for the full result.
3. **Warm up.** The first request on a cold connection is slow. Open connections early, and keep a small pool of ready synthesizers. Our backend synthesizes a short test phrase at start-up for exactly this reason.

[![Diagram: 4.4 Speed: don't wait for the whole paragraph](/diagrams/03-speech-to-text-and-text-to-speech/06-4-4-speed-dont-wait-for-the-whole-paragraph.svg)](/diagrams/03-speech-to-text-and-text-to-speech/06-4-4-speed-dont-wait-for-the-whole-paragraph.svg)

---

## Part 5: Taking turns

Real conversation is about **timing**, and that's what separates a pleasant bot from an annoying one.

### 5.1 End of turn (endpointing)

"Has the caller finished?" is the hardest question in voice agents. Too eager and you interrupt (our phone-number bug). Too patient and the agent feels slow. Practical tactics:

- **Change the timeout per question.** A short timeout for yes/no, a long one for numbers and addresses.
- **Let the LLM ask for the rest.** If the turn looks incomplete (6 digits of a 10-digit number), the prompt can tell the agent to wait or ask for "the rest of the number" instead of starting over.
- **Prefer DTMF** for digits when you can.
- **Try semantic end-of-turn detection**, which judges whether the sentence sounds complete, not just whether it's quiet.

### 5.2 Barge-in

People interrupt. When the caller starts speaking while the agent is talking, the agent should stop right away:

[![Diagram: 5.2 Barge-in](/diagrams/03-speech-to-text-and-text-to-speech/07-5-2-barge-in.svg)](/diagrams/03-speech-to-text-and-text-to-speech/07-5-2-barge-in.svg)

Three things must all stop: audio **already queued** for playback, **synthesis** in progress, and the **LLM reply** being generated. Miss one and the agent keeps talking over the caller, or answers a question the caller abandoned. Also guard against false triggers: a cough or background TV shouldn't cut the agent off. Many systems require a minimum amount of speech energy or a few hundred milliseconds of speech first.

### 5.3 Echo

On a speakerphone, the agent's own voice can leak back into the microphone, and the bot "barges in" on itself. Phones and ACS do echo cancellation. In browser tests, make sure the microphone is opened with echo cancellation turned on.

### 5.4 A rough latency budget

Every stage adds delay. Here is a rough budget for a cascade. Measure your own; these are ballpark figures, not promises.

| Stage | Rough time |
|---|---|
| Waiting to be sure the caller finished (silence timeout) | 0.5 to 1.5 s |
| STT final result after that | 0.1 to 0.3 s |
| LLM time to first sentence | 0.3 to 1.0 s (more if it calls a tool) |
| TTS time to first audio | 0.1 to 0.3 s |
| Network and telephony | 0.1 to 0.2 s |
| **Total, end of speech to agent's voice** | **about 1 to 3 s** |

Notice that the biggest single item is often the **silence timeout**, the same setting that broke our phone numbers. Latency and accuracy pull against each other right there, which is why per-question tuning is worth it.

---

## Part 6: Best practices

### Speech-to-text

- [ ] Set the language explicitly when you know it. Use language detection only with a short candidate list.
- [ ] Tune the silence timeout **per question type**, and test it with real callers on real phones.
- [ ] Add a **phrase list** for product names, jargon and common phrases.
- [ ] Offer **keypad entry** for digits, and test that it works.
- [ ] Use partial results for barge-in and UI hints; act only on finals.
- [ ] If you pool recognizers, **reset all session settings** when returning them to the pool.
- [ ] Match the audio format you declare (sample rate, bits, channels) to what you actually send. A mismatch sounds like chipmunks or slow motion to the recognizer.

### Text-to-speech

- [ ] Write for the ear: short sentences, one idea each, no long lists.
- [ ] Use SSML `say-as` for phone numbers, dates and codes. Read codes back slowly, in groups.
- [ ] Stream sentence by sentence, and stream audio out as it's produced.
- [ ] Use a **raw** output format that matches the call's sample rate.
- [ ] Warm up connections and pool synthesizers.
- [ ] Keep one consistent voice per agent; switching voices mid-call is jarring.

### Conversation design

- [ ] Confirm critical values ("Is your number 416-555-0123?"), but don't confirm everything.
- [ ] Plan for silence ("Are you still there?") and for interruptions (barge-in).
- [ ] Let callers say "repeat that", "go back" or "agent", and handle them.

### Privacy and security

- [ ] Transcripts contain personal data: phone numbers, names, sometimes codes. **Mask digits in logs** (we log them as `#`), and never log one-time codes.
- [ ] Decide how long you keep recordings and transcripts, and write it down.
- [ ] Use managed identities, not keys, for your speech resources.

### Testing

- [ ] Measure **word error rate (WER)** on your own recordings: (substitutions + deletions + insertions) ÷ number of words actually spoken. For example, 2 wrong words in a 50-word sample is 4%.
- [ ] Keep a small test set of real (consented, anonymized) calls, including noisy ones, accents, and people reading numbers in groups.
- [ ] Track end-to-end latency per turn in production, not just in demos.

---

## Glossary

<details>
<summary>Show all 20 terms</summary>

- **STT / ASR:** speech-to-text, also called automatic speech recognition.
- **TTS:** text-to-speech.
- **Cascade:** STT, then an LLM, then TTS, as separate steps.
- **Speech-to-speech / realtime model:** one model that takes audio in and produces audio out.
- **Sample rate:** audio measurements per second (Hz).
- **PCM:** raw, uncompressed audio samples.
- **Narrowband:** phone-quality audio (roughly 300 to 3,400 Hz).
- **Spectrogram:** a picture of which frequencies are present over time.
- **VAD:** voice activity detection; tells speech from silence.
- **Segmentation silence timeout:** how much silence ends a phrase.
- **Partial / final result:** a running guess, and a finished phrase.
- **ITN:** inverse text normalization; "four one six" becomes "416".
- **Phrase list:** words you tell the recognizer to expect.
- **SSML:** markup for controlling TTS.
- **Phoneme:** a single sound in a language.
- **Prosody:** rhythm, stress and intonation.
- **Vocoder:** the model that turns a spectrogram into a waveform.
- **Barge-in:** the caller interrupting the agent.
- **DTMF:** keypad tones.
- **WER:** word error rate.

</details>

---

## Key takeaways

1. Speech recognition can hear every word correctly and still fail, because **deciding when someone has finished** is a separate problem, and on phone lines it's the harder one.
2. Phone audio is narrowband, noisy and full of pauses. Test on real phone calls.
3. For speaking, **time to first sound** is what callers feel: stream sentence by sentence, warm up, and use the right raw format.
4. Treat turn-taking (end of turn, barge-in, echo) as a core feature, not polish.
5. Pooling and caching speech objects saves time, but only if every session starts clean.
