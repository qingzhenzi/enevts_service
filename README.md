# Nuxt Minimal Starter

> 文档：
> - 设备接入完整指南：[docs/device-integration.md](docs/device-integration.md)
> - API 参考：[docs/device-api.md](docs/device-api.md)
>
> 本地演示：`pnpm demo:seed` 写入演示设备和 3 天历史，然后按 `data/demo-device.env` 运行 `pnpm device:sim`。
> 测试：`pnpm test:unit`（纯逻辑）、`pnpm test:e2e`（真实 HTTP）、`pnpm test`（全部）。
> 启动后访问 `/docs` 查看网页版文档。
> 环境变量示例见 `.env.example`。


Look at the [Nuxt documentation](https://nuxt.com/docs/getting-started/introduction) to learn more.

## Setup

Make sure to install dependencies:

```bash
# npm
npm install

# pnpm
pnpm install

# yarn
yarn install

# bun
bun install
```

## Development Server

Start the development server on `http://localhost:3000`:

```bash
# npm
npm run dev

# pnpm
pnpm dev

# yarn
yarn dev

# bun
bun run dev
```

## Production

Build the application for production:

```bash
# npm
npm run build

# pnpm
pnpm build

# yarn
yarn build

# bun
bun run build
```

Locally preview production build:

```bash
# npm
npm run preview

# pnpm
pnpm preview

# yarn
yarn preview

# bun
bun run preview
```

Check out the [deployment documentation](https://nuxt.com/docs/getting-started/deployment) for more information.
