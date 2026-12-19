<script lang="ts">
  import { ParaglideJS } from '@inlang/paraglide-sveltekit';
  import { i18n } from '$lib/i18n';
  import MarkdownMessage from './MarkdownMessage.svelte';

  let { value, languageTag }: { value: string; languageTag: 'en' | 'es' } = $props();
</script>

<ParaglideJS {i18n} {languageTag}>
  <MarkdownMessage {value} />
</ParaglideJS>
