/** IME confirmation owns Enter, including Safari's compositionend-before-keydown order. */
export function isComposingEnter(event: KeyboardEvent): boolean {
  return event.key === 'Enter' && (event.isComposing || event.keyCode === 229);
}
