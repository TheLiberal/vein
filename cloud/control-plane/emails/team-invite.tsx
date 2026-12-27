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

export function TeamInviteEmail({
  url,
  organizationName,
  role,
}: {
  url: string;
  organizationName: string;
  role: string;
}) {
  return (
    <Html>
      <Head />
      <Preview>You&apos;re invited to {organizationName} on Vein Cloud</Preview>
      <Body style={body}>
        <Container style={card}>
          <Text style={brand}>VEIN CLOUD</Text>
          <Heading style={heading}>Join {organizationName}</Heading>
          <Text style={copy}>
            You&apos;ve been invited to join{" "}
            <strong>{organizationName}</strong> on Vein Cloud as{" "}
            <strong>{role}</strong>. This invitation expires in 7 days.
          </Text>
          <Section style={{ margin: "24px 0" }}>
            <Button href={url} style={button}>
              Accept invitation
            </Button>
          </Section>
          <Hr style={hr} />
          <Text style={footer}>
            If you weren&apos;t expecting this invitation, you can ignore this
            email.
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
