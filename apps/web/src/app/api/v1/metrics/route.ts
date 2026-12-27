import { NextResponse } from 'next/server';

function denyMetricsProxy(): NextResponse {
  return NextResponse.json(
    { error: 'Infrastructure metrics are not accessible via the web proxy.' },
    {
      status: 403,
      headers: {
        'Cache-Control': 'no-store',
      },
    },
  );
}

export function GET(): NextResponse {
  return denyMetricsProxy();
}
export function HEAD(): NextResponse {
  return denyMetricsProxy();
}
export function POST(): NextResponse {
  return denyMetricsProxy();
}
export function PUT(): NextResponse {
  return denyMetricsProxy();
}
export function PATCH(): NextResponse {
  return denyMetricsProxy();
}
export function DELETE(): NextResponse {
  return denyMetricsProxy();
}
export function OPTIONS(): NextResponse {
  return denyMetricsProxy();
}
