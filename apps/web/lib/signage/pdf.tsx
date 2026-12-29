import { Document, Page, StyleSheet, Text, View, renderToStream } from '@react-pdf/renderer';
import { Readable } from 'node:stream';
import type { MonitoringNotice } from './notice';

// Brand-ish palette (react-pdf can't read CSS custom properties): navy + aqua.
const styles = StyleSheet.create({
  page: {
    padding: 64,
    fontFamily: 'Helvetica',
    alignItems: 'center',
    justifyContent: 'center',
  },
  heading: {
    fontSize: 15,
    letterSpacing: 4,
    fontFamily: 'Helvetica-Bold',
    color: '#0B1F3A',
    textAlign: 'center',
  },
  rule: { width: 96, height: 3, backgroundColor: '#16B8C4', marginVertical: 28 },
  statement: {
    fontSize: 28,
    fontFamily: 'Helvetica-Bold',
    color: '#0B1F3A',
    textAlign: 'center',
    maxWidth: 430,
    lineHeight: 1.3,
  },
  facility: {
    marginTop: 44,
    fontSize: 13,
    fontFamily: 'Helvetica-Bold',
    color: '#0B1F3A',
    textAlign: 'center',
  },
  footer: { marginTop: 6, fontSize: 11, color: '#5B6B7F', textAlign: 'center' },
});

function NoticeDoc({ notice }: { notice: MonitoringNotice }) {
  return (
    <Document title="Monitoring notice">
      <Page size="LETTER" style={styles.page}>
        <Text style={styles.heading}>{notice.heading}</Text>
        <View style={styles.rule} />
        <Text style={styles.statement}>{notice.statement}</Text>
        {notice.facilityLine && <Text style={styles.facility}>{notice.facilityLine}</Text>}
        {notice.footer && <Text style={styles.footer}>{notice.footer}</Text>}
      </Page>
    </Document>
  );
}

/** Stream the monitoring notice as a downloadable PDF Response. */
export async function noticePdfResponse(
  notice: MonitoringNotice,
  filename: string,
): Promise<Response> {
  const nodeStream = (await renderToStream(<NoticeDoc notice={notice} />)) as Readable;
  const webStream = Readable.toWeb(nodeStream) as ReadableStream;
  return new Response(webStream, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}
