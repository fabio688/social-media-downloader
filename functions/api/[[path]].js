// Cloudflare Pages Function: every /api/* request goes to the Flask app on Render.
import { proxyToOrigin } from '../../cloudflare/proxy.js';

export const onRequest = ({ request, env }) => proxyToOrigin(request, env);
