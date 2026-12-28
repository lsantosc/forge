import type { NextConfig } from "next";

const config: NextConfig = {
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${process.env.FORGE_API_URL ?? "http://127.0.0.1:3000"}/api/:path*`,
      },
    ];
  },
};

export default config;
