import path from 'node:path';
import { fileURLToPath } from 'node:url';
import webpack from 'webpack';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '../..');

export default {
  mode: 'development',
  context: projectRoot,
  entry: { harness: path.join(here, 'harness.js'), composer: path.join(here, 'composer.js'), create: path.join(here, 'create.js') },
  output: {
    path: path.join(projectRoot, '.tmp/chat-outbox-e2e'),
    filename: '[name].js',
    publicPath: '/',
    clean: false,
  },
  target: 'web',
  devtool: false,
  resolve: {
    extensions: ['.js', '.ts'],
    modules: [
      path.join(projectRoot, 'node_modules'),
      path.join(projectRoot, 'app_front/node_modules'),
    ],
  },
  module: {
    rules: [
      { test: /\.ts$/i, loader: 'esbuild-loader', options: { loader: 'ts', target: 'es2022' } },
      // Styles are irrelevant to these tests.
      { test: /\.s?css$/i, type: 'asset/source' },
    ],
  },
  resolveLoader: { modules: [path.join(projectRoot, 'node_modules'), path.join(projectRoot, 'app_front/node_modules')] },
  plugins: [
    new webpack.DefinePlugin({
      'process.env.NODE_ENV': JSON.stringify('development'),
    }),
  ],
};
