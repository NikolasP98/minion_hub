import assert from 'node:assert/strict';
import type { Page } from '@playwright/test';

export async function scanWhatsAppOff(page: Page) {
  const issues = await page.evaluate(() => {
    const allowed = [
      '[data-plugin-off-row="whatsapp"]',
      '[data-plugin-still-sends]',
      '[data-plugin-record="message-history"]',
      '[data-plugin-record="crm-channel-widget"]',
      '[data-plugin-record="contact-identities"]',
      '[data-plugin-record="identity-list"]',
      '[data-plugin-record="doors-whatsapp-number"]',
      '[data-plugin-record="home-feed-channel-group"]',
      '[data-plugin-record="pos-funnel-channel"]',
    ].join(',');
    const pattern = /\bWhatsApp\b|QA-OFF-WA-[A-Z0-9-]+/i;
    const errors = [];
    for (const node of document.querySelectorAll('body *')) {
      if (
        !node.getClientRects().length ||
        getComputedStyle(node).visibility === 'hidden' ||
        node.closest(allowed)
      )
        continue;
      const text = Array.from(node.childNodes)
        .filter((child) => child.nodeType === Node.TEXT_NODE)
        .map((child) => child.textContent)
        .join('');
      const labels = ['title', 'alt', 'aria-label', 'placeholder'].map((key) => [
        key,
        node.getAttribute(key),
      ]);
      for (const [source, value] of [['text', text], ...labels]) {
        const match = value?.match(pattern);
        if (match) errors.push(node.tagName + ' ' + source + ' ' + match[0]);
      }
    }
    const interactive =
      'textarea,[contenteditable]:not([contenteditable="false"]),[data-composer-channel],button[aria-label="Send"]';
    for (const record of document.querySelectorAll('[data-plugin-record]')) {
      if (record.querySelector(interactive))
        errors.push(record.getAttribute('data-plugin-record') + ' composer');
    }
    return errors;
  });
  assert.equal(
    issues.length,
    0,
    `Visible Off channel outside a permitted record on ${new URL(page.url()).pathname}: ${issues.join(', ')}`,
  );
}
