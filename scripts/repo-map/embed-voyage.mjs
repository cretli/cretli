// Remote embedding provider. Loaded only with an explicit `--provider voyage`;
// it sends chunk text to api.voyageai.com.
export function createVoyageProvider({ model = 'voyage-code-3', apiKey = process.env.VOYAGE_API_KEY } = {}) {
  if (!apiKey) throw new Error('VOYAGE_API_KEY is required for --provider voyage');
  return {
    name: 'voyage',
    model,
    calls: 0,
    async embed(texts) {
      this.calls += 1;
      const res = await fetch('https://api.voyageai.com/v1/embeddings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ input: texts, model, input_type: 'document' }),
      });
      if (!res.ok) throw new Error(`Voyage API ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const json = await res.json();
      return json.data.map((row) => Float32Array.from(row.embedding));
    },
  };
}
