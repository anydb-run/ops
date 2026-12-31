export default async (call, domain) => {
  const { Sites: site_li = [], TotalCount: count } = await call('ListSites', [
      ['SiteName', domain],
      ['SiteSearchType', 'exact']
    ]),
    [site] = site_li
  if (
    count !== 1 ||
    site?.SiteName !== domain ||
    !site.SiteId ||
    site.AccessType !== 'CNAME'
  )
    throw new Error('Expected one CNAME site')
  return site
}
