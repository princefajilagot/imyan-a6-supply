# Imyan AI Supply — A6API channel 8085

OpenAI-compatible reverse proxy for an own Mistral Vibe account pool calling api.mistral.ai/v1/conversations.

Endpoints: /v1/chat/completions, /v1/responses, /v1/embeddings, /v1/images/generations, /v1/videos, /v1/models, /health.
Deployment: /root/x402-glm/mistral_proxy.mjs on 66.245.221.62, systemd unit x402-mistral-vibe.service, local 127.0.0.1:8121, public https://mv.66.245.221.62.sslip.io/v1.
