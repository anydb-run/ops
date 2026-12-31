export default {
  workspaces: {
    '.': {
      // The Huawei SDK requires uuid in DefaultUserAgent but omits it from its manifest.
      ignoreDependencies: ['uuid'],
      entry: [
        'init.js',
        'tool/worker/unused.js',
        'lib/cloud/*/*/edge/*.js',
        'tool/dns/mail.js',
        'tool/mail/import.js',
        'tool/mail/config.js',
        'tool/dns/ns.aliyun_to_huawei.js',
        'tool/esa/deploy.js',
        'tool/site/deploy.js',
        'tool/site/cf.js',
        'npm/site/link.js',
        'npm/site/init.js',
        'tool/easytier/setup.js',
        'nix/gen.js',
        'nix/build.js',
        'nix/setup/run.js',
        'nix/setup/reset.js',
        'nix/setup/verify.js',
        'nix/deploy.js',
        'nix/anydb.js',
        'nix/ssh.sync.js',
        'nix/update.js',
        'soft/deploy.js',
        'soft/*/index.js',
        'soft/*/update.js',
        'soft/purge/token.js',
        'lib/nix/SOFT.js',
        'lib/net/easytier.js',
        'lib/s3/dist.js',
        'lib/cloud/aliyun/cdn.js',
        'lib/cloud/aliyun/esa.js',
        'lib/cloud/huawei/dnsChallenge.js',
        'test/*.test.js'
      ],
      project: ['**/*.js']
    },
    cf: {
      entry: [
        'deploy.js',
        'new.js',
        'rm.js',
        'sqlInit.js',
        '**/src/index.js',
        '**/wrangler.js'
      ],
      project: ['**/*.js']
    }
  },
  paths: {
    'lib/*': ['./lib/*'],
    '_/*': ['./cf/_/*'],
    'conf/*': ['./conf/*']
  },
  ignoreBinaries: [
    'nix',
    'nix-env',
    'nix-store',
    'nix-copy-closure',
    'nix-collect-garbage',
    'install'
  ]
}
