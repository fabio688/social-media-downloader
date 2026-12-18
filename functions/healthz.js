// Cloudflare Pages Function: /healthz is pinged by the keep-alive workflow to keep Render awake.
import { proxyToOrigin } from '../cloudflare/proxy.js';

export const onRequest = ({ request, env }) => proxyToOrigin(request, env);
