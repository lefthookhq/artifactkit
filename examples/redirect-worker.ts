/**
 * artifactkit.io → artifactkit.dev, path and query preserved, 301 so search engines follow the
 * canonical host. Deploy as its own worker (wrangler.redirect.jsonc) so a redirect can never take the
 * serving worker down with it.
 */

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    return Response.redirect(`https://artifactkit.dev${url.pathname}${url.search}`, 301);
  },
};
