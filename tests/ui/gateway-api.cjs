// Serves central's paged gateway API (list with search/status/paging, summary, one gateway)
// from an in-memory list, so UI tests run without a central server.
// `gateways` is a function returning the current list; `onCreate(name)` handles POST /api/gateways.
function serveGateways(target, gateways, { onCreate } = {}) {
  const status = (g, filter) => filter === 'active' ? !g.revoked : filter === 'revoked' ? g.revoked
    : filter === 'pending' ? !g.revoked && !g.enrolled : filter === 'online' ? !g.revoked && g.online
    : filter === 'offline' ? !g.revoked && g.enrolled && !g.online : true;
  const summary = () => ({ total: gateways().length, online: gateways().filter(g => g.online).length });
  return target.route(url => /^\/api\/gateways(\/|$)/.test(new URL(url).pathname), async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (request.method() === 'POST' && path === '/api/gateways' && onCreate) return route.fulfill({ status: 201, json: onCreate(request.postDataJSON().name) });
    if (request.method() !== 'GET') return route.fallback();
    if (path === '/api/gateways/summary') return route.fulfill({ json: summary() });
    if (path === '/api/gateways') {
      const search = (url.searchParams.get('search') || '').toLowerCase(), filter = url.searchParams.get('status') || '';
      const offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit') || 50);
      const found = gateways().filter(g => status(g, filter) && (!search || g.name.toLowerCase().includes(search) || g.id.startsWith(search)))
        .sort((a, b) => a.name.localeCompare(b.name));
      return route.fulfill({ json: { gateways: found.slice(offset, offset + limit), hasMore: found.length > offset + limit, offset, summary: summary() } });
    }
    const id = decodeURIComponent(path.split('/')[3] || ''), found = gateways().find(g => g.id === id);
    if (path.split('/').length === 4) return found ? route.fulfill({ json: { gateway: found, summary: summary() } }) : route.fulfill({ status: 404, json: { error: 'Gateway not found.' } });
    return route.fallback();
  });
}
module.exports = { serveGateways };
