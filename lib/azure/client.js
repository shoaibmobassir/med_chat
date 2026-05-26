/**
 * Azure AI Foundry Client
 * Primary/fallback model chain with streaming support
 */
import OpenAI from 'openai';

const client = new OpenAI({
  apiKey: process.env.AZURE_AI_FOUNDRY_API_KEY,
  baseURL: process.env.AZURE_AI_FOUNDRY_ENDPOINT,
});

const CHAT_MODELS = [
  process.env.AZURE_CHAT_MODEL_PRIMARY,
  process.env.AZURE_CHAT_MODEL_FALLBACK1,
  process.env.AZURE_CHAT_MODEL_FALLBACK2,
].filter(Boolean);

const PARSING_MODELS = [
  process.env.AZURE_PARSING_MODEL_PRIMARY,
  process.env.AZURE_PARSING_MODEL_FALLBACK1,
].filter(Boolean);

/**
 * Call Azure AI with automatic fallback chain
 */
export async function chatCompletion(messages, options = {}) {
  const {
    models = CHAT_MODELS,
    temperature = 0.3,
    maxTokens = 2048,
    stream = false,
    responseFormat,
  } = options;

  let lastError = null;

  for (const model of models) {
    try {
      const params = {
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream,
      };

      if (responseFormat) {
        params.response_format = responseFormat;
      }

      const response = await client.chat.completions.create(params);
      return response;
    } catch (error) {
      console.error(`[Azure] Model ${model} failed:`, error.message);
      lastError = error;
      continue;
    }
  }

  throw new Error(`All models failed. Last error: ${lastError?.message}`);
}

/**
 * Streaming chat completion with fallback
 */
export async function streamChatCompletion(messages, options = {}) {
  const {
    models = CHAT_MODELS,
    temperature = 0.3,
    maxTokens = 2048,
  } = options;

  let lastError = null;

  for (const model of models) {
    try {
      const stream = await client.chat.completions.create({
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: true,
      });
      return stream;
    } catch (error) {
      console.error(`[Azure Stream] Model ${model} failed:`, error.message);
      lastError = error;
      continue;
    }
  }

  throw new Error(`All models failed for streaming. Last error: ${lastError?.message}`);
}

/**
 * Fast parsing completion (uses lighter models)
 */
export async function parseCompletion(messages, options = {}) {
  return chatCompletion(messages, {
    ...options,
    models: PARSING_MODELS,
    temperature: 0.1,
    maxTokens: options.maxTokens || 1024,
  });
}

export { client };
