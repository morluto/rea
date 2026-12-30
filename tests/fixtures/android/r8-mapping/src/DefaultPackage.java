import fixture.mapping.Original;

public final class DefaultPackage {
  public Original original;

  public DefaultPackage() { original = new Original(); }
  public int run(int value) { return original.choose(value); }
  public String run(String value) { return original.choose(value); }
  public Original.Nested link(Original.Nested value) { return value; }
}
