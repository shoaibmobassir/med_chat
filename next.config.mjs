/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    // Allow long-running report generation (Azure models can be slow)
    serverActions: { bodySizeLimit: '2mb' },
  },
};

export default nextConfig;
