export const isInventoryPortalUrl = (rawUrl: string): boolean => {
  try {
    const url = new URL(rawUrl, 'http://localhost');
    const hostname = url.hostname.toLowerCase();
    const pathname = url.pathname.toLowerCase();
    return (
      hostname.startsWith('inv.')
      || hostname.includes('inv.localhost')
      || pathname === '/inv'
      || pathname.startsWith('/inv/')
      || pathname === '/inventario-portal'
      || url.searchParams.get('portal')?.toLowerCase() === 'inv'
    );
  } catch {
    return false;
  }
};

export const stripInventoryPortalFromUrl = (rawUrl: string): string => {
  try {
    const url = new URL(rawUrl, 'http://localhost');
    if (url.searchParams.get('portal')?.toLowerCase() === 'inv') {
      url.searchParams.delete('portal');
    }
    const pathname = url.pathname.toLowerCase();
    if (pathname === '/inv' || pathname.startsWith('/inv/') || pathname === '/inventario-portal') {
      url.pathname = '/';
    }
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return rawUrl;
  }
};
