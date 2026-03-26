# Easy Reader
I vibe coded this app to test out Google AI Studio and Gemini text to speech. After building the initial prototype with AI Studio, I downloaded it and enhanced it with Claude Code. 

This app is designed to help actors practice for an audition.
1. You upload a PDF of a script which gets parsed. You select your role, the AI will read the other characters
2. We send requests to Gemini TTS to cache the AI voice lines
3. The AI uses Google Chrome's speech recongition API to listen to your lines. It will only speak when you finish your part or you manually click.

## Run Locally
**Prerequisites:**  Node.js

1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## Resources

The Gemini API, aka called through Google GenAI in TypeScript has API documentation here: [https://ai.google.dev/gemini-api/docs/speech-generation#supported-models]()
