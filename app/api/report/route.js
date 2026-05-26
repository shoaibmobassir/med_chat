/**
 * On-demand Report Generation Endpoint
 * Called when user clicks "Generate Report" button
 */
// Increase route timeout — report generation can take 30-60s on slower Azure models
export const maxDuration = 90;

import { NextResponse } from 'next/server';
import { generateReport } from '../../../lib/agents/reportAgent.js';

export async function POST(request) {
  try {
    const { memory, conversationHistory = [] } = await request.json();

    if (!memory || !memory.chiefComplaint) {
      return NextResponse.json({
        error: 'Not enough information to generate a report. Please continue the conversation.'
      }, { status: 400 });
    }

    const report = await generateReport(memory, conversationHistory);

    return NextResponse.json(report);

  } catch (error) {
    console.error('[ReportAPI] Error:', error);
    return NextResponse.json({ error: 'Failed to generate report' }, { status: 500 });
  }
}
