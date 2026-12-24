import redirect from 'lib/cdn/edge/apex.js'

addEventListener('fetch', (event) => event.respondWith(redirect(event.request)))
