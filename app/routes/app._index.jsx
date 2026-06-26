import { useEffect, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { connectMongo } from "../mongodb.server";
import Announcement from "../models/Announcement";

export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  // Connect to MongoDB
  await connectMongo();

  // Retrieve current metafield value from Shopify using Admin GraphQL API
  let currentAnnouncement = "";
  try {
    const shopResponse = await admin.graphql(
      `#graphql
      query GetAnnouncementMetafield {
        shop {
          metafield(namespace: "my_app", key: "announcement") {
            value
          }
        }
      }`
    );
    const shopJson = await shopResponse.json();
    currentAnnouncement = shopJson.data?.shop?.metafield?.value || "";
  } catch (error) {
    console.error("Error fetching metafield from Shopify:", error);
  }

  // Fetch audit history from MongoDB (sorted by newest first, limited to last 15 entries)
  let auditHistory = [];
  try {
    const announcements = await Announcement.find({})
      .sort({ createdAt: -1 })
      .limit(15)
      .lean();
    
    auditHistory = announcements.map((ann) => ({
      id: ann._id.toString(),
      text: ann.text,
      createdAt: ann.createdAt.toISOString(),
    }));
  } catch (error) {
    console.error("Error fetching audit history from MongoDB:", error);
  }

  return { currentAnnouncement, auditHistory };
};

export const action = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const text = formData.get("announcement")?.toString() || "";

  // 1. Save to MongoDB database (audit history)
  try {
    await connectMongo();
    await Announcement.create({ text });
    console.log("✅ Saved announcement to MongoDB:", text);
  } catch (error) {
    console.error("Error saving announcement to MongoDB:", error);
    return { success: false, errors: [{ message: "Database save failed" }] };
  }

  // 2. Sync to Shopify Shop Metafield
  try {
    // Retrieve the Shop GID
    const shopQuery = await admin.graphql(
      `#graphql
      query GetShopId {
        shop {
          id
        }
      }`
    );
    const shopQueryJson = await shopQuery.json();
    const shopId = shopQueryJson.data?.shop?.id;

    if (!shopId) {
      throw new Error("Unable to retrieve Shop GID");
    }

    // Try to create the metafield definition with storefront access so it is accessible in Liquid
    // Shopify will return a user error if it already exists, which is safe to ignore
    const definitionResponse = await admin.graphql(
      `#graphql
      mutation CreateMetafieldDefinition($definition: MetafieldDefinitionInput!) {
        metafieldDefinitionCreate(definition: $definition) {
          createdDefinition {
            id
          }
          userErrors {
            field
            message
          }
        }
      }`,
      {
        variables: {
          definition: {
            name: "Announcement Banner Text",
            namespace: "my_app",
            key: "announcement",
            type: "single_line_text_field",
            ownerType: "SHOP",
            access: {
              storefront: "PUBLIC_READ",
            },
          },
        },
      }
    );
    const definitionJson = await definitionResponse.json();
    console.log("Metafield definition upsert result:", JSON.stringify(definitionJson));

    // Save the metafield value to the Shop
    const setMetafieldResponse = await admin.graphql(
      `#graphql
      mutation MetafieldsSet($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          metafields {
            id
            value
          }
          userErrors {
            field
            message
          }
        }
      }`,
      {
        variables: {
          metafields: [
            {
              ownerId: shopId,
              namespace: "my_app",
              key: "announcement",
              type: "single_line_text_field",
              value: text,
            },
          ],
        },
      }
    );
    const setMetafieldJson = await setMetafieldResponse.json();
    const userErrors = setMetafieldJson.data?.metafieldsSet?.userErrors || [];
    
    if (userErrors.length > 0) {
      console.error("Metafields set user errors:", userErrors);
      return { success: false, errors: userErrors };
    }

    console.log("✅ Synced announcement metafield to Shopify:", text);
    return { success: true, currentAnnouncement: text };
  } catch (error) {
    console.error("Error syncing metafield to Shopify:", error);
    return { success: false, errors: [{ message: error.message }] };
  }
};

export default function Index() {
  const fetcher = useFetcher();
  const { currentAnnouncement, auditHistory } = useLoaderData();
  const [text, setText] = useState(currentAnnouncement || "");
  const shopify = useAppBridge();

  const isSaving =
    ["loading", "submitting"].includes(fetcher.state) &&
    fetcher.formMethod === "POST";

  // Keep input synced if loader updates (e.g. after database action completes)
  useEffect(() => {
    if (fetcher.data?.success) {
      shopify.toast.show("Announcement saved and synced successfully!");
    } else if (fetcher.data?.success === false) {
      shopify.toast.show("Failed to save announcement");
    }
  }, [fetcher.data, shopify]);

  return (
    <s-page heading="Announcement Banner Dashboard">
      <s-section heading="Configure Announcement Text">
        <s-paragraph>
          Update the banner announcement text below. Saving will store the text in MongoDB for your audit history and sync it live to your storefront Shop Metafield.
        </s-paragraph>

        <s-box
          padding="base"
          borderWidth="base"
          borderRadius="base"
          background="subdued"
          style={{ marginTop: "16px" }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
            <div>
              <label
                style={{
                  display: "block",
                  fontSize: "14px",
                  fontWeight: "600",
                  marginBottom: "8px",
                  color: "#303030",
                }}
              >
                Announcement Text
              </label>
              <input
                type="text"
                name="announcement"
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    fetcher.submit({ announcement: text }, { method: "POST" });
                  }
                }}
                placeholder="e.g., Sale 50% Off! Use code SALE50"
                style={{
                  width: "100%",
                  padding: "10px 14px",
                  fontSize: "14px",
                  border: "1px solid #c9cccf",
                  borderRadius: "8px",
                  boxSizing: "border-box",
                  fontFamily: "inherit",
                  outline: "none",
                  transition: "border-color 0.2s, box-shadow 0.2s",
                }}
              />
            </div>
            <div>
              <s-button
                variant="primary"
                onClick={() => {
                  fetcher.submit({ announcement: text }, { method: "POST" });
                }}
                {...(isSaving ? { loading: true } : {})}
              >
                Save
              </s-button>
            </div>
          </div>
        </s-box>
      </s-section>

      <s-section heading="Audit History (MongoDB Logs)">
        <s-paragraph>
          The audit trail below displays history of saved announcements from your MongoDB database.
        </s-paragraph>

        <s-stack direction="block" gap="base" style={{ marginTop: "16px" }}>
          {auditHistory.length === 0 ? (
            <s-box padding="base" borderWidth="base" borderRadius="base">
              <s-paragraph>No history records found in database.</s-paragraph>
            </s-box>
          ) : (
            auditHistory.map((item) => (
              <s-box
                key={item.id}
                padding="base"
                borderWidth="base"
                borderRadius="base"
                background="subdued"
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <div style={{ flex: 1, paddingRight: "16px" }}>
                  <span style={{ fontSize: "14px", fontWeight: "600", color: "#303030" }}>
                    {item.text === "" ? (
                      <em style={{ color: "#8c9196" }}>(Banner Cleared)</em>
                    ) : (
                      item.text
                    )}
                  </span>
                </div>
                <div style={{ fontSize: "12px", color: "#6d7175", whiteSpace: "nowrap" }}>
                  {new Date(item.createdAt).toLocaleString(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </div>
              </s-box>
            ))
          )}
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
