import { GoogleGenAI } from "@google/genai";

let cachedAiClient: GoogleGenAI | null = null;
let cachedAiApiKey: string | undefined;

export function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return null;
  }
  if (!cachedAiClient || cachedAiApiKey !== apiKey) {
    cachedAiClient = new GoogleGenAI({ apiKey });
    cachedAiApiKey = apiKey;
  }
  return cachedAiClient;
}
