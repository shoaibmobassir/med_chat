import "./globals.css";

export const metadata = {
  title: "MedChat — AI Medical Information Assistant",
  description: "World-class medical diagnostic chatbot combining MedAgent-Pro evidence-based reasoning with MedExAgent interactive diagnostic POMDP. Powered by Azure AI Foundry.",
  keywords: "medical chatbot, AI diagnosis, evidence-based medicine, clinical guidelines, MedAgent-Pro, MedExAgent",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="theme-color" content="#0a0e1a" />
        <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🏥</text></svg>" />
      </head>
      <body>{children}</body>
    </html>
  );
}
