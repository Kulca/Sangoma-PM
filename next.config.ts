import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The app is served publicly under /app on the marketing site's origin (see
  // /home/team/shared/site/src/routes/app/$.ts). basePath makes every in-app
  // link, asset and route resolve under /app so navigating inside the app stays
  // inside the app instead of falling back to the marketing site.
  basePath: "/app",
  experimental: {
    serverActions: {
      // Every sign-in, sign-up, convert and sign-out is a Server Action POST.
      // Next aborts an action whose Origin does not match the host it was
      // forwarded with, and the platform edge masks the host with an internal
      // name. The site proxy forwards the browser's Origin host, and these
      // entries are the belt-and-braces allow-list for the public site origins
      // (the platform subdomains plus a future custom domain).
      allowedOrigins: ["*.conew.app", "*.cto.site", "localhost:3002", "127.0.0.1:3002"],
    },
  },
};

export default nextConfig;
