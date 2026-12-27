export const mavenPomFixture = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.example</groupId>
    <artifactId>demo-parent</artifactId>
    <version>9.0.0</version>
    <relativePath>../pom.xml</relativePath>
  </parent>
  <artifactId>demo</artifactId>
  <version>\${revision}</version>
  <packaging>jar</packaging>
  <properties>
    <revision>1.2.3</revision>
    <jackson.version>2.17.2</jackson.version>
  </properties>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-dependencies</artifactId>
        <version>3.3.4</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
      <dependency>
        <groupId>com.fasterxml.jackson.core</groupId>
        <artifactId>jackson-databind</artifactId>
        <version>\${jackson.version}</version>
      </dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>com.fasterxml.jackson.core</groupId>
      <artifactId>jackson-databind</artifactId>
      <scope>compile</scope>
      <optional>false</optional>
      <exclusions>
        <exclusion>
          <groupId>com.fasterxml.jackson.core</groupId>
          <artifactId>jackson-annotations</artifactId>
        </exclusion>
      </exclusions>
    </dependency>
    <dependency>
      <groupId>org.junit.jupiter</groupId>
      <artifactId>junit-jupiter</artifactId>
      <version>[5.10,6.0)</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
</project>
`;

export const qualifiedMavenPropertiesFixture = `<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:a="urn:revisions" xmlns:b="urn:revisions">
  <modelVersion>4.0.0</modelVersion>
  <groupId>example</groupId>
  <artifactId>qualified-properties</artifactId>
  <version>\${a:revision}</version>
  <properties>
    <revision>0</revision>
    <a:revision>11</a:revision>
    <b:revision>22</b:revision>
  </properties>
  <dependencies>
    <dependency>
      <groupId>example</groupId>
      <artifactId>dependency</artifactId>
      <version>\${b:revision}</version>
    </dependency>
  </dependencies>
</project>
`;

export const mavenPropertyValuesFixture = `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>example</groupId>
  <artifactId>property-values</artifactId>
  <version>\${revision}</version>
  <properties>
    <revision> &#xA0;1.2.3&#xA0; </revision>
    <dependency.version>&#xFEFF;2.0&#xFEFF;</dependency.version>
    <marker>&#xA0;&#xFEFF;</marker>
    <plain> \tordinary value\n </plain>
    <blank> \t\n </blank>
    <mirror> &#xA0;https://fixture-user:fixture-password@example.invalid/repository&#xFEFF; </mirror>
  </properties>
  <dependencies>
    <dependency>
      <groupId>example</groupId><artifactId>dependency</artifactId>
      <version>\${dependency.version}</version>
    </dependency>
  </dependencies>
</project>
`;

export const gradleModuleFixture = `{
  "formatVersion": "1.1",
  "component": {
    "group": "com.example",
    "module": "demo",
    "version": "1.2.3"
  },
  "createdBy": {
    "gradle": {
      "version": "8.10.2"
    }
  },
  "variants": [
    {
      "name": "apiElements",
      "attributes": {
        "org.gradle.usage": "java-api",
        "org.gradle.category": "library"
      },
      "dependencies": [
        {
          "group": "com.fasterxml.jackson.core",
          "module": "jackson-databind",
          "version": { "requires": "2.17.2" },
          "excludes": [
            {
              "group": "com.fasterxml.jackson.core",
              "module": "jackson-annotations"
            }
          ]
        }
      ]
    },
    {
      "name": "runtimeElements",
      "attributes": {
        "org.gradle.usage": "java-runtime",
        "org.gradle.category": "library"
      },
      "dependencyConstraints": [
        {
          "group": "org.slf4j",
          "module": "slf4j-api",
          "version": { "requires": "2.0.16" }
        }
      ]
    },
    {
      "name": "demoPlatform",
      "attributes": {
        "org.gradle.category": "platform"
      },
      "dependencyConstraints": [
        {
          "group": "com.fasterxml.jackson.core",
          "module": "jackson-databind",
          "version": { "strictly": "[2.17,2.18)" }
        }
      ]
    }
  ]
}
`;

export const gradleArtifactSelectorFixtures = {
  module: `{
  "formatVersion": "1.1",
  "component": { "group": "com.example", "module": "demo", "version": "1.0" },
  "createdBy": { "gradle": { "version": "9.8.1" } },
  "variants": [
    {
      "name": "runtimeElements",
      "attributes": {
        "org.gradle.category": "library",
        "org.gradle.usage": "java-runtime"
      },
      "dependencies": [
        {
          "group": "io.netty",
          "module": "netty-transport-native-epoll",
          "version": { "requires": "4.1.101.Final" },
          "thirdPartyCompatibility": {
            "artifactSelector": {
              "name": "netty-transport-native-epoll",
              "type": "jar",
              "extension": "jar",
              "classifier": "linux-x86_64"
            }
          }
        },
        {
          "group": "io.netty",
          "module": "netty-transport-native-epoll",
          "version": { "requires": "4.1.101.Final" },
          "thirdPartyCompatibility": {
            "artifactSelector": {
              "name": "netty-transport-native-epoll",
              "type": "jar",
              "extension": "jar",
              "classifier": "linux-aarch_64"
            }
          }
        },
        {
          "group": "org.example",
          "module": "ext-only",
          "version": { "requires": "1.0" },
          "excludes": [{ "group": "*", "module": "*" }],
          "thirdPartyCompatibility": {
            "artifactSelector": {
              "name": "ext-only",
              "type": "aar",
              "extension": "aar"
            }
          }
        },
        {
          "group": "org.example",
          "module": "plain",
          "version": { "requires": "1.0" }
        },
        {
          "group": "com.example",
          "module": "natives",
          "version": { "requires": "2.0" },
          "excludes": [{ "group": "*", "module": "*" }],
          "thirdPartyCompatibility": {
            "artifactSelector": {
              "name": "natives",
              "type": "zip",
              "extension": "zip",
              "classifier": "natives-linux"
            }
          }
        }
      ]
    }
  ]
}
`,
  pom: `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>demo</artifactId>
  <version>1.0</version>
  <dependencies>
    <dependency>
      <groupId>org.example</groupId>
      <artifactId>plain</artifactId>
      <version>1.0</version>
      <scope>compile</scope>
    </dependency>
    <dependency>
      <groupId>io.netty</groupId>
      <artifactId>netty-transport-native-epoll</artifactId>
      <version>4.1.101.Final</version>
      <classifier>linux-x86_64</classifier>
      <scope>runtime</scope>
    </dependency>
    <dependency>
      <groupId>io.netty</groupId>
      <artifactId>netty-transport-native-epoll</artifactId>
      <version>4.1.101.Final</version>
      <classifier>linux-aarch_64</classifier>
      <scope>runtime</scope>
    </dependency>
    <dependency>
      <groupId>org.example</groupId>
      <artifactId>ext-only</artifactId>
      <version>1.0</version>
      <type>aar</type>
      <scope>runtime</scope>
      <exclusions>
        <exclusion>
          <groupId>*</groupId>
          <artifactId>*</artifactId>
        </exclusion>
      </exclusions>
    </dependency>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>natives</artifactId>
      <version>2.0</version>
      <type>zip</type>
      <classifier>natives-linux</classifier>
      <scope>runtime</scope>
      <exclusions>
        <exclusion>
          <groupId>*</groupId>
          <artifactId>*</artifactId>
        </exclusion>
      </exclusions>
    </dependency>
  </dependencies>
</project>
`,
} as const;

export const gradleRedirectVariantFixture = (
  declarations: Readonly<Record<string, unknown>>,
): string =>
  JSON.stringify({
    formatVersion: "1.1",
    component: {
      group: "com.example",
      module: "demo",
      version: "1.0.0",
    },
    variants: [
      {
        name: "runtimeElements",
        attributes: {
          "org.gradle.category": "library",
          "org.gradle.usage": "java-runtime",
        },
        "available-at": {
          group: "com.example",
          module: "demo-runtime",
          version: "1.0.0",
          url: "../../demo-runtime/1.0.0/demo-runtime-1.0.0.module",
        },
        ...declarations,
      },
    ],
  });
