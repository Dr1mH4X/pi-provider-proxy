export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Match Pi's models.json parser while keeping string contents intact. */
export function stripJsonComments(text) {
  return text
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, match => match[0] === '"' ? match : '')
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail) => tail ?? (match[0] === '"' ? match : ''));
}

export function parseModelsJson(text) {
  return JSON.parse(stripJsonComments(stripBom(text)));
}
