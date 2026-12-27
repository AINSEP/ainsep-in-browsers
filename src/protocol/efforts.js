// Every effort level each provider's API accepts. A given model may take only some of them.
export const providerEfforts = {
  openai: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  anthropic: ['low', 'medium', 'high', 'xhigh', 'max'],
  gemini: ['minimal', 'low', 'medium', 'high', 'xhigh'],
};

export const efforts = [...new Set(Object.values(providerEfforts).flat())];
