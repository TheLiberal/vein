import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Preview,
  Section,
  Text,
} from "@react-email/components";

export function MagicLinkEmail({
  url,
  email,
}: {
  url: string;
  email: string;
}) {
  return (
    <Html>
      <Head />
      <Preview>Sign in to Vein Cloud</Preview>
      <Body style={body}>
        <Container style={card}>
          <Text style={brand}>VEIN CLOUD</Text>
          <Heading style={heading}>Sign in to your workspace</Heading>
          <Text style={copy}>
            Click the button below to sign in as <strong>{email}</strong>. This
            link expires in 10 minutes and can only be used once.
          </Text>
          <Section style={{ margin: "24px 0" }}>
            <Button href={url} style={button}>
              Sign in to Vein Cloud
            </Button>
          </Section>
          <Hr style={hr} />
          <Text style={footer}>
            If you didn&apos;t request this email, you can safely ignore it.
          </Text>
        </Container>
      </Body>
    </Html>
  );
}

const body = {
  backgroundColor: "#0d0d10",
  fontFamily:
    '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  padding: "40px 16px",
};

const card = {
  backgroundColor: "#15151a",
  border: "1px solid #262632",
  borderRadius: "12px",
  maxWidth: "480px",
  margin: "0 auto",
  padding: "32px",
};

const brand = {
  color: "#f43f5e",
  fontSize: "11px",
  fontWeight: 700,
  letterSpacing: "0.14em",
  margin: "0 0 12px",
};

const heading = {
  color: "#f4f4f6",
  fontSize: "22px",
  fontWeight: 600,
  margin: "0 0 12px",
};

const copy = {
  color: "#a1a1b0",
  fontSize: "14px",
  lineHeight: "22px",
  margin: "0",
};

const button = {
  backgroundColor: "#e11d48",
  borderRadius: "8px",
  color: "#fff5f7",
  display: "inline-block",
  fontSize: "14px",
  fontWeight: 600,
  padding: "12px 22px",
  textDecoration: "none",
};

const hr = {
  borderColor: "#262632",
  margin: "24px 0 16px",
};

const footer = {
  color: "#6b6b78",
  fontSize: "12px",
  lineHeight: "18px",
  margin: "0",
};
