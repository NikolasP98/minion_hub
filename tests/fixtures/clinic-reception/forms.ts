/** Simulates only the server transport for the browser fixture. The actual
 * database transition and RLS are verified in the PostgreSQL test. */
export function enhance(node: HTMLFormElement) {
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    window.dispatchEvent(
      new CustomEvent('clinic-fixture-submit', {
        detail: {
          action: node.getAttribute('action'),
          fields: new FormData(node, event.submitter),
        },
      }),
    );
  };
  node.addEventListener('submit', submit);
  return { destroy: () => node.removeEventListener('submit', submit) };
}

/** The fixture serializes no application records or framework-specific types. */
export const deserialize = (text: string) => JSON.parse(text);
