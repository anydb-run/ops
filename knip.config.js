export default {
  workspaces: {
    '.': {
      // The Huawei SDK requires uuid in DefaultUserAgent but omits it from its manifest.
      ignoreDependencies: ['uuid'],
      entry: [
        'init.js',
        'esa/*.js',
        'tool/dns/ns.aliyun_to_huawei.js',
        'tool/esa/deploy.js',
        'tool/site/deploy.js',
        'tool/easytier/setup.js',
        'nix/gen.js',
        'nix/build.js',
        'nix/setup/run.js',
        'nix/setup/reset.js',
        'nix/setup/verify.js',
        'nix/deploy.js',
        'nix/ssh.sync.js',
        'nix/update.js',
        'soft/deploy.js',
        'lib/nix/SOFT.js',
        'lib/net/easytier.js',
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
        'ops/src/index.js',
        'ops/wrangler.js',
        '_/tmpl/src/index.js',
        '_/tmpl/wrangler.js'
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
