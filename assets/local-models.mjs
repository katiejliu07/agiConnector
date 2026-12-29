export const codexModels = [
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
];

export function profileModels(profile) {
  return profile?.provider === 'chatgpt' ? codexModels : profile?.models || [];
}
