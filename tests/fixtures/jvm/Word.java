package sample;

public final class Word implements Comparable<Word> {
    private final String text;

    public Word(String text) {
        this.text = text;
    }

    @Override
    public int compareTo(Word value) {
        return text.compareTo(value.text);
    }
}
