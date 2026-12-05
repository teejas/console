export function normalizedWords(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

const stopWords = new Set<string>([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'd', 'for', 'from',
  'got', 'had', 'has', 'have', 'he', 'her', 'here', 'his', 'i', 'if', 'in', 'is',
  'it', 'its', 'just', 'll', 'm', 'me', 'my', 'of', 'on', 'or', 'our', 're', 's',
  'she', 'so', 't', 'that', 'the', 'their', 'them', 'there', 'they', 'this', 'to',
  'up', 'us', 've', 'was', 'we', 'were', 'what', 'when', 'will', 'with', 'you', 'your',
]);

export function answerTokens(text: string): string[] {
  const words = normalizedWords(text).split(' ').filter(Boolean);
  if (!words.length) return [];
  const content = [...new Set(words.filter(word => word.length > 1 && !stopWords.has(word)))];
  return content.length ? content : [...new Set(words)];
}
